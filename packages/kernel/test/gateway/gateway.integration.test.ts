/**
 * The gateway against a fresh database, with the stub pack, fixed Settings and Calendar, and Record (story 14): one
 * test per row of the plan's I/O matrix. Providers are the scripted provider from test-utils, or capturing doubles
 * built with upstream's `LanguageModel.make` and `DecisionModel.make`.
 */
import { assert, expect, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { events } from "@kernel/db/schema/record";
import { type ImageId, JobId, PrecedentId, PriceListVersionId, QuestionId } from "@kernel/domain/ids";
import type { Mode } from "@kernel/domain/messages/out/exports/session";
import { Kind, WorkingDay } from "@kernel/domain/vocabulary";
import { ATTR_FAILURE_REASON } from "@kernel/durable/seal";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import {
  ImageMissing,
  InstructionsMissing,
  ProviderUnavailable,
  ScoringFailed,
  ScoringOutputInvalid,
  ScriptedInLive,
} from "@kernel/kernel/gateway/errors";
import { Gateway, gatewayOf } from "@kernel/kernel/gateway/Gateway";
import { type PriceList, PriceLists } from "@kernel/kernel/gateway/priceList";
import type { ProviderLayer, ProviderOverrides } from "@kernel/kernel/gateway/providers";
import { packLayer } from "@kernel/kernel/pack";
import { Record, recordOf } from "@kernel/kernel/record/Record";
import { type BundleVersion, Settings } from "@kernel/kernel/settings/Settings";
import { everythingTheExporterShips, recordingTracing } from "@kernel/observability/spans/spanRecorder";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { type RightAnswerRow, RightAnswers, layer as scriptedLayer } from "@kernel/test-utils/scriptedProvider";
import { stubBundleVersion, stubModels, stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { asc, eq } from "drizzle-orm";
import { Deferred, Effect, Fiber, Layer, Logger, Metric, Schema } from "effect";
import { Decision, DecisionModel } from "effect/ai";
import { Base64 } from "effect/encoding";
import { capturingProvider, providerFailure, recordingSlot } from "./doubles.js";

type Stub = typeof stubPack;

const uuid7 = (): string => Bun.randomUUIDv7();
const newJobId = () => JobId.make(uuid7());
const jobSubject = (jobId: JobId) => ({ _tag: "Job" as const, jobId });

/** A PNG header, a planted marker and a suffix: the bytes Record stores and the provider must get unchanged. */
const MARKER = "PLANTED-image-marker-5f2a91";
const imageBytes = (suffix: string) =>
  new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new TextEncoder().encode(`${MARKER}:${suffix}`)]);

const SECRET = "PLANTED-provider-secret-03be7d";

const priceListVersionId = PriceListVersionId.make("01937a00-0000-7000-8000-0000000000b1");
/** Prices for the stub student's scripted reference and the doubles' teacher. */
const prices: PriceList = {
  priceListVersionId,
  prices: [
    {
      provider: "scripted",
      modelId: stubBundleVersion.bundle.model.modelId,
      inputMicroUsdPerMillion: 3_000_000,
      outputMicroUsdPerMillion: 15_000_000,
      maxOutputTokens: 1_000_000,
    },
  ],
};

/** The stub bundle with instructions for the shared identities too. */
const fullBundle: BundleVersion<Stub> = {
  ...stubBundleVersion,
  bundle: {
    ...stubBundleVersion.bundle,
    instructions: { ...stubBundleVersion.bundle.instructions, distiller: "Merge.", analyst: "Plan the query." },
  },
};

/** The gateway with Record, fixed Settings and prices, the stub pack and a scripted table, over the file's `Db`. */
const gatewayEnv = <R = never>(a: {
  readonly mode?: Mode;
  readonly scripted?: ProviderLayer<R>;
  readonly rows?: ReadonlyArray<RightAnswerRow>;
  readonly bundle?: BundleVersion<Stub>;
  readonly providers?: ProviderOverrides;
}) => {
  const base = Layer.mergeAll(Calendar.fixed(WorkingDay.make(3)), packLayer(stubPack));
  const services = Layer.mergeAll(
    Record.layer,
    Settings.fixed({ bundle: a.bundle ?? fullBundle, policy: stubPolicyVersion, models: stubModels }),
    PriceLists.fixed(prices),
    RightAnswers.inMemory(a.rows ?? []),
  ).pipe(Layer.provideMerge(base));
  return Gateway.layer({
    mode: a.mode ?? "simulation",
    ...(a.scripted === undefined ? {} : { scripted: a.scripted }),
    ...(a.providers === undefined ? {} : { providers: a.providers }),
  }).pipe(Layer.provideMerge(services));
};

const record = recordOf<Stub>();
const gateway = gatewayOf<Stub>();

/** A scripted row for an image, with a reading and two scoring answers, and optional cases. */
const rowFor = (imageId: ImageId, cases?: RightAnswerRow["cases"]): RightAnswerRow => ({
  receiptNumber: `R-${imageId.slice(0, 8)}`,
  imageId,
  kind: Kind.make("plain/r1"),
  subKind: "a",
  answers: {
    StubReading: { right: { topic: "books", size: 3 } },
    legible: { right: 0.95 },
    category: { right: "special" },
  },
  ...(cases === undefined ? {} : { cases }),
});

/** The stored image's id, from the bytes' SHA-256 (no Record needed). */
const sha256 = (bytes: Uint8Array): ImageId => new Bun.CryptoHasher("sha256").update(bytes).digest("hex") as ImageId;

const storeImage = (bytes: Uint8Array) => Effect.flatMap(record, (r) => r.storeImage(bytes, "image/png"));

const extraction = (
  jobId: JobId,
  imageId: ImageId,
  step = "extract/student",
  level: "student" | "teacher" = "student",
) =>
  ({
    identity: "extraction",
    input: { jobId, imageId, budgetLimit: 50_000 },
    images: [imageId],
    level,
    purpose: "live",
    subject: jobSubject(jobId),
    step,
  }) as const;

const decision = (jobId: JobId, step = "decide/student") =>
  ({
    identity: "decision",
    input: {
      jobId,
      topic: "books",
      size: 3,
      policyVersionId: stubPolicyVersion.policyVersionId,
      precedentIds: [],
      budgetLimit: 50_000,
    },
    level: "student",
    purpose: "live",
    subject: jobSubject(jobId),
    step,
  }) as const;

const Scored = Decision.make({
  input: Schema.Struct({ photo: Decision.Image }),
  decisions: {
    legible: Decision.probability({ instructions: "The image is a legible item" }),
    category: Decision.classify({ instructions: "The item's category", criteria: { plain: null, special: null } }),
  },
});

const scoreRequest = (jobId: JobId, imageId: ImageId) => ({
  subject: jobSubject(jobId),
  step: "intake",
  purpose: "live" as const,
  definition: Scored,
  images: [imageId],
  input: (images: ReadonlyArray<{ readonly mediaType: string; readonly bytes: Uint8Array }>) => ({
    photo: { mediaType: images[0]?.mediaType ?? "", data: images[0]?.bytes ?? new Uint8Array() },
  }),
});

const tagsOfJob = (jobId: JobId) =>
  Effect.flatMap(record, (r) => Effect.map(r.eventsOfJob(jobId), (stored) => stored.map((s) => s.event._tag)));

const eventsOfJob = (jobId: JobId) =>
  Effect.flatMap(record, (r) => Effect.map(r.eventsOfJob(jobId), (stored) => stored.map((s) => s.event)));

/** The raw JSON payloads of a job's rows, as the database holds them. */
const payloadsOfJob = (jobId: JobId) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const rows = yield* db.select().from(events).where(eq(events.jobId, jobId)).orderBy(asc(events.position));
    return JSON.stringify(rows.map((row) => row.payload));
  });

/** A logger that renders each line as logfmt into `lines`. */
const capturingLogs = () => {
  const lines: Array<string> = [];
  const logLayer = Logger.layer([Logger.map(Logger.formatLogFmt, (line) => void lines.push(line))]);
  return { lines, layer: logLayer };
};

/** The sum of a counter in the current registry, optionally only where every given attribute matches. */
const counter = (id: string, attributes: { readonly [key: string]: string } = {}) =>
  Effect.map(Metric.snapshot, (snapshots) =>
    snapshots
      .filter((s) => s.id === id)
      .filter((s) => Object.entries(attributes).every(([k, v]) => s.attributes?.[k] === v))
      .reduce((total, s) => total + (s.type === "Counter" ? Number(s.state.count) : 0), 0),
  );

const freshRegistry = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.provideService(effect, Metric.MetricRegistry, new Map());

layer(freshDatabaseLayer("gateway_meter"), { timeout: 120_000 })("Gateway", (it) => {
  it.effect("REQ-088: a successful call is Started then Metered; a failing one Started then Failed", () => {
    const jobId = newJobId();
    const bytes = imageBytes("req-088");
    const imageId = sha256(bytes);
    const failing = capturingProvider({ generateText: () => Effect.fail(providerFailure("boom")) });
    return Effect.gen(function* () {
      yield* storeImage(bytes);
      const g = yield* gateway;
      const ok = yield* g.run(extraction(jobId, imageId));
      assert.deepStrictEqual(ok.ending, { _tag: "Proposed", proposal: { topic: "books", size: 3 } });
      // The failing call: the same job, through the failing double on a second gateway.
      const failed = yield* Effect.flatMap(gateway, (other) => other.run(decision(jobId))).pipe(
        Effect.provide(gatewayEnv({ scripted: failing.slot })),
      );
      assert.deepStrictEqual(failed.ending, { _tag: "CallFailed" });
      const stored = yield* eventsOfJob(jobId);
      assert.deepStrictEqual(
        stored.map((e) => e._tag),
        [
          "RunStarted",
          "ModelCallStarted",
          "ModelCallMetered",
          "RunEnded",
          "RunStarted",
          "ModelCallStarted",
          "ModelCallFailed",
          "RunEnded",
        ],
      );
      const failedEvent = stored[6];
      assert.strictEqual(failedEvent?._tag === "ModelCallFailed" ? failedEvent.failure : undefined, "provider");
      assert.strictEqual(failedEvent?._tag === "ModelCallFailed" ? failedEvent.callId : undefined, failed.callId);
      const endings = stored.flatMap((e) => (e._tag === "RunEnded" ? [e.ending._tag] : []));
      assert.deepStrictEqual(endings, ["Proposed", "CallFailed"]);
      // The call events name the run and the call.
      const started = stored[1];
      assert.isTrue(started?._tag === "ModelCallStarted" && started.runId === ok.runId && started.callId === ok.callId);
    }).pipe(Effect.provide(gatewayEnv({ scripted: scriptedLayer, rows: [rowFor(imageId)] })));
  });

  it.effect("REQ-089: an answer without usage is metered as not provider-reported, with no counts and no cost", () => {
    const jobId = newJobId();
    const bytes = imageBytes("req-089");
    const imageId = sha256(bytes);
    return Effect.gen(function* () {
      yield* storeImage(bytes);
      const result = yield* Effect.flatMap(gateway, (g) => g.run(extraction(jobId, imageId)));
      assert.strictEqual(result.ending._tag, "Proposed");
      const metered = (yield* eventsOfJob(jobId)).find((e) => e._tag === "ModelCallMetered");
      assert.deepStrictEqual(metered, {
        _tag: "ModelCallMetered",
        callId: result.callId,
        purpose: "live",
        providerReported: false,
      });
    }).pipe(
      Effect.provide(
        gatewayEnv({ scripted: scriptedLayer, rows: [rowFor(imageId, { StubReading: { _tag: "MissingUsage" } })] }),
      ),
    );
  });

  it.effect("REQ-088b: an undecodable answer is metered with its usage and ends MalformedOutput", () => {
    const jobId = newJobId();
    const bytes = imageBytes("req-088b");
    const imageId = sha256(bytes);
    return Effect.gen(function* () {
      yield* storeImage(bytes);
      const result = yield* Effect.flatMap(gateway, (g) => g.run(extraction(jobId, imageId)));
      assert.deepStrictEqual(result.ending, { _tag: "MalformedOutput" });
      const stored = yield* eventsOfJob(jobId);
      assert.deepStrictEqual(
        stored.map((e) => e._tag),
        ["RunStarted", "ModelCallStarted", "ModelCallMetered", "RunEnded"],
      );
      const metered = stored[2];
      assert.isTrue(metered?._tag === "ModelCallMetered" && metered.providerReported);
      if (metered?._tag !== "ModelCallMetered") return;
      assert.deepStrictEqual(metered.inputTokens?.label, "estimated");
      assert.deepStrictEqual(metered.outputTokens?.source, "scripted");
      assert.isDefined(metered.cost);
    }).pipe(
      Effect.provide(
        gatewayEnv({ scripted: scriptedLayer, rows: [rowFor(imageId, { StubReading: { _tag: "MalformedOutput" } })] }),
      ),
    );
  });

  it.effect("an answer with a key its Schema does not name is malformed (strict decode)", () => {
    const jobId = newJobId();
    const bytes = imageBytes("strict");
    const imageId = sha256(bytes);
    const extra = capturingProvider({
      generateText: () =>
        Effect.succeed([
          { type: "text", text: JSON.stringify({ topic: "books", size: 3, extra: true }) },
          { type: "finish", reason: "stop", usage: { inputTokens: { total: 4 }, outputTokens: { total: 2 } } },
        ]),
    });
    return Effect.gen(function* () {
      yield* storeImage(bytes);
      const result = yield* Effect.flatMap(gateway, (g) => g.run(extraction(jobId, imageId)));
      assert.deepStrictEqual(result.ending, { _tag: "MalformedOutput" });
      assert.deepStrictEqual(yield* tagsOfJob(jobId), [
        "RunStarted",
        "ModelCallStarted",
        "ModelCallMetered",
        "RunEnded",
      ]);
    }).pipe(Effect.provide(gatewayEnv({ scripted: extra.slot })));
  });

  it.effect(
    "REQ-095: the slot gets the bundle's model for a student, the settings' for teacher, analyst, scoring",
    () => {
      const jobId = newJobId();
      const bytes = imageBytes("req-095");
      const imageId = sha256(bytes);
      const slot = recordingSlot(scriptedLayer);
      return Effect.gen(function* () {
        yield* storeImage(bytes);
        const g = yield* gateway;
        yield* g.run(extraction(jobId, imageId));
        yield* g.run(extraction(jobId, imageId, "extract/teacher", "teacher"));
        yield* g.run({
          identity: "planning",
          input: {
            _tag: "Planning",
            question: { questionId: QuestionId.make(uuid7()), text: "How many jobs did I send?" },
            catalogue: ["jobs"],
            budgetLimit: 50_000,
          },
          level: "teacher",
          purpose: "question",
          subject: jobSubject(jobId),
          step: "plan",
        });
        yield* g.score(scoreRequest(jobId, imageId));
        assert.deepStrictEqual(slot.modelIds, [
          stubBundleVersion.bundle.model.modelId,
          stubModels.teacher.modelId,
          stubModels.analyst.modelId,
          stubModels.scoring.modelId,
        ]);
        const models = (yield* eventsOfJob(jobId)).flatMap((e) => (e._tag === "ModelCallStarted" ? [e.model] : []));
        assert.deepStrictEqual(models, [
          stubBundleVersion.bundle.model,
          stubModels.teacher,
          stubModels.analyst,
          stubModels.scoring,
        ]);
      }).pipe(Effect.provide(gatewayEnv({ scripted: slot.slot, rows: [rowFor(imageId)] })));
    },
  );

  it.effect("REQ-096: a scripted reference in live mode is refused, records nothing and calls no slot", () => {
    const jobId = newJobId();
    const bytes = imageBytes("req-096");
    const imageId = sha256(bytes);
    const slot = recordingSlot(capturingProvider().slot);
    return Effect.gen(function* () {
      yield* storeImage(bytes);
      const g = yield* gateway;
      const runError = yield* Effect.flip(g.run(extraction(jobId, imageId)));
      assert.instanceOf(runError, ScriptedInLive);
      assert.deepStrictEqual(Object.keys(runError), ["_tag"]);
      const scoreError = yield* Effect.flip(g.score(scoreRequest(jobId, imageId)));
      assert.instanceOf(scoreError, ScriptedInLive);
      assert.deepStrictEqual(yield* tagsOfJob(jobId), []);
      assert.deepStrictEqual(slot.modelIds, []);
    }).pipe(Effect.provide(gatewayEnv({ mode: "live", scripted: slot.slot })));
  });

  it.effect("a provider with no layer, and an identity with no instructions, are refused before any event", () => {
    const jobId = newJobId();
    // A provider whose entry refuses (here OpenCode Go, overridden: since story 63 its real entry would call the real
    // endpoint whenever a key is in the environment). Every real provider is reached in tests through a stub override.
    const unbound: ProviderOverrides = { "opencode-go": Effect.fail(new ProviderUnavailable()) };
    const unboundBundle: BundleVersion<Stub> = {
      ...fullBundle,
      bundle: { ...fullBundle.bundle, model: { provider: "opencode-go", modelId: "test-unbound-model" } },
    };
    return Effect.gen(function* () {
      const unavailable = yield* Effect.flip(Effect.flatMap(gateway, (g) => g.run(decision(jobId)))).pipe(
        Effect.provide(
          gatewayEnv({ mode: "live", scripted: capturingProvider().slot, bundle: unboundBundle, providers: unbound }),
        ),
      );
      assert.instanceOf(unavailable, ProviderUnavailable);
      // A bundle that names no distiller instructions (the stub pack's defaults name them since story 59).
      const { distiller: _distiller, ...withoutDistiller } = stubBundleVersion.bundle.instructions;
      const noDistiller: BundleVersion<Stub> = {
        ...stubBundleVersion,
        bundle: { ...stubBundleVersion.bundle, instructions: withoutDistiller },
      };
      const missing = yield* Effect.flip(
        Effect.flatMap(gateway, (g) =>
          g.run({
            identity: "distiller",
            input: {
              kind: Kind.make("plain/r1"),
              precedents: [
                {
                  precedentId: PrecedentId.make(uuid7()),
                  precedent: { policyRef: "r1", ruling: "Books count." },
                },
              ],
              budgetLimit: 50_000,
            },
            level: "teacher",
            purpose: "live",
            subject: jobSubject(jobId),
            step: "distil",
            memoryVersionId: stubBundleVersion.bundle.memoryVersionId,
          }),
        ),
      ).pipe(Effect.provide(gatewayEnv({ scripted: capturingProvider().slot, bundle: noDistiller })));
      assert.instanceOf(missing, InstructionsMissing);
      assert.deepStrictEqual(yield* tagsOfJob(jobId), []);
    }).pipe(Effect.provide(gatewayEnv({})));
  });

  it.effect("the shared identities' RunStarted records ids, never the content they were handed", () => {
    const jobId = newJobId();
    const questionId = QuestionId.make(uuid7());
    const precedentId = PrecedentId.make(uuid7());
    const double = capturingProvider();
    const base = { level: "teacher", purpose: "question", subject: jobSubject(jobId) } as const;
    return Effect.gen(function* () {
      const g = yield* gateway;
      yield* g.run({
        ...base,
        identity: "distiller",
        step: "distil",
        input: {
          kind: Kind.make("plain/r1"),
          precedents: [{ precedentId, precedent: { policyRef: "r1", ruling: "Books count." } }],
          budgetLimit: 50_000,
        },
        memoryVersionId: stubBundleVersion.bundle.memoryVersionId,
      });
      yield* g.run({
        ...base,
        identity: "planning",
        step: "plan",
        input: { _tag: "Planning", question: { questionId, text: "Which jobs?" }, catalogue: ["jobs"], budgetLimit: 1 },
      });
      yield* g.run({
        ...base,
        identity: "interpreting",
        step: "interpret",
        input: {
          _tag: "Interpreting",
          question: { questionId, text: "Which jobs?" },
          rows: [{ rowId: "row-1", values: { title: "a book" } }],
          figures: [],
          budgetLimit: 1,
        },
      });
      const inputs = (yield* eventsOfJob(jobId)).flatMap((e) =>
        e._tag === "RunStarted" ? [{ identity: e.identity, input: e.input }] : [],
      );
      assert.deepStrictEqual(inputs, [
        {
          identity: "distiller",
          input: {
            kind: Kind.make("plain/r1"),
            memoryVersionId: stubBundleVersion.bundle.memoryVersionId,
            precedentIds: [precedentId],
            budgetLimit: 50_000,
          },
        },
        { identity: "analyst", input: { _tag: "Planning", questionId, exports: ["jobs"], budgetLimit: 1 } },
        {
          identity: "analyst",
          input: { _tag: "Interpreting", questionId, rowIds: ["row-1"], figures: [], budgetLimit: 1 },
        },
      ]);
      // The prompts held the content, under the bundle's instructions for the identity.
      const systems = double.captured.language.map((options) => options.prompt.content[0]);
      assert.deepStrictEqual(
        systems.map((m) => (m?.role === "system" ? m.content : undefined)),
        ["Merge.", "Plan the query.", "Plan the query."],
      );
      assert.include(JSON.stringify(double.captured.language[0]?.prompt), "Books count.");
    }).pipe(Effect.provide(gatewayEnv({ scripted: double.slot })));
  });

  it.effect("REQ-098: no run and no scoring call passes a toolkit", () => {
    const jobId = newJobId();
    const bytes = imageBytes("req-098");
    const imageId = sha256(bytes);
    const double = capturingProvider();
    return Effect.gen(function* () {
      yield* storeImage(bytes);
      const g = yield* gateway;
      yield* g.run(extraction(jobId, imageId));
      yield* g.run(decision(jobId));
      yield* g.score(scoreRequest(jobId, imageId));
      assert.strictEqual(double.captured.language.length, 2);
      for (const options of double.captured.language) {
        assert.deepStrictEqual(options.tools, []);
        assert.strictEqual(options.toolChoice, "none");
      }
      assert.strictEqual(double.captured.decision.length, 1);
      for (const options of double.captured.decision) assert.notProperty(options, "tools");
    }).pipe(Effect.provide(gatewayEnv({ scripted: double.slot })));
  });

  it.effect("REQ-338: the stored image reaches the provider as a file part with its bytes, never a URL", () => {
    const jobId = newJobId();
    const bytes = imageBytes("req-338");
    const imageId = sha256(bytes);
    const double = capturingProvider();
    return Effect.gen(function* () {
      yield* storeImage(bytes);
      yield* Effect.flatMap(gateway, (g) => g.run(extraction(jobId, imageId)));
      const [options] = double.captured.language;
      const parts = (options?.prompt.content ?? []).flatMap((message) =>
        message.role === "user" || message.role === "assistant" ? message.content : [],
      );
      const files = parts.filter((part) => part.type === "file");
      assert.strictEqual(files.length, 1);
      const file = files[0];
      if (file?.type !== "file") return;
      assert.strictEqual(file.mediaType, "image/png");
      assert.notInstanceOf(file.data, URL);
      assert.deepStrictEqual(file.data instanceof Uint8Array ? Array.from(file.data) : file.data, Array.from(bytes));
      assert.isFalse(parts.some((part) => part.type === "file" && part.data instanceof URL));
    }).pipe(Effect.provide(gatewayEnv({ scripted: double.slot })));
  });

  it.effect("REQ-338: a missing image id is refused with ImageMissing and records nothing", () => {
    const jobId = newJobId();
    const absent = sha256(imageBytes("never-stored"));
    const double = capturingProvider();
    return Effect.gen(function* () {
      const g = yield* gateway;
      const runError = yield* Effect.flip(g.run(extraction(jobId, absent)));
      assert.instanceOf(runError, ImageMissing);
      const scoreError = yield* Effect.flip(g.score(scoreRequest(jobId, absent)));
      assert.instanceOf(scoreError, ImageMissing);
      assert.deepStrictEqual(yield* tagsOfJob(jobId), []);
      assert.strictEqual(double.captured.language.length + double.captured.decision.length, 0);
    }).pipe(Effect.provide(gatewayEnv({ scripted: double.slot })));
  });

  it.effect("REQ-342: the image's marker stays in record.images: not in events, spans, logs or the result", () => {
    const jobId = newJobId();
    const bytes = imageBytes("req-342");
    const imageId = sha256(bytes);
    const tracing = recordingTracing(true);
    const logs = capturingLogs();
    return Effect.gen(function* () {
      yield* storeImage(bytes);
      const g = yield* gateway;
      const result = yield* g
        .run(extraction(jobId, imageId))
        .pipe(Effect.provide(Layer.mergeAll(tracing.layer, logs.layer)));
      const scored = yield* g
        .score(scoreRequest(jobId, imageId))
        .pipe(Effect.provide(Layer.mergeAll(tracing.layer, logs.layer)));
      const stored = yield* Effect.flatMap(record, (r) => r.readImage(imageId));
      assert.isTrue(stored._tag === "Some" && new TextDecoder().decode(stored.value.bytes).includes(MARKER));
      const spans = tracing.exported();
      assert.isTrue(
        spans.some((span) => span.name === "gateway.call"),
        "the gateway's span was exported",
      );
      const sinks = [
        yield* payloadsOfJob(jobId),
        spans.map(everythingTheExporterShips).join("\n"),
        logs.lines.join("\n"),
        JSON.stringify(result),
        JSON.stringify(scored),
      ];
      const forms = [MARKER, Base64.encode(new TextEncoder().encode(MARKER)), Base64.encode(bytes)];
      for (const sink of sinks) for (const form of forms) expect(sink).not.toContain(form);
    }).pipe(Effect.provide(gatewayEnv({ scripted: scriptedLayer, rows: [rowFor(imageId)] })));
  });

  it.effect("REQ-261: the counters mirror one metered call's end event, tokens and cost", () => {
    const jobId = newJobId();
    const bytes = imageBytes("req-261");
    const imageId = sha256(bytes);
    return freshRegistry(
      Effect.gen(function* () {
        yield* storeImage(bytes);
        yield* Effect.flatMap(gateway, (g) => g.run(extraction(jobId, imageId)));
        const metered = (yield* eventsOfJob(jobId)).find((e) => e._tag === "ModelCallMetered");
        if (metered?._tag !== "ModelCallMetered") return assert.fail("no ModelCallMetered");
        const tokens = (metered.inputTokens?.value ?? 0) + (metered.outputTokens?.value ?? 0);
        assert.isAbove(tokens, 0);
        assert.strictEqual(metered.cost?.label, "converted");
        assert.strictEqual(metered.cost?.priceListVersionId, priceListVersionId);
        assert.strictEqual(yield* counter("kernel_calls_total"), 1);
        assert.strictEqual(yield* counter("kernel_calls_total", { result: "metered" }), 1);
        assert.strictEqual(yield* counter("kernel_tokens_total"), tokens);
        assert.strictEqual(yield* counter("kernel_cost_micro_usd_total"), metered.cost?.microUsd);
      }).pipe(Effect.provide(gatewayEnv({ scripted: scriptedLayer, rows: [rowFor(imageId)] }))),
    );
  });

  it.effect("REQ-097: 1,234 and 567 provider tokens convert to 12,207 micro-USD", () => {
    const jobId = newJobId();
    const bytes = imageBytes("req-097");
    const imageId = sha256(bytes);
    const double = capturingProvider();
    return Effect.gen(function* () {
      yield* storeImage(bytes);
      yield* Effect.flatMap(gateway, (g) => g.run(extraction(jobId, imageId)));
      const metered = (yield* eventsOfJob(jobId)).find((e) => e._tag === "ModelCallMetered");
      assert.deepStrictEqual(metered?._tag === "ModelCallMetered" ? metered.cost : undefined, {
        microUsd: 12207,
        label: "converted",
        priceListVersionId,
      });
      assert.deepStrictEqual(metered?._tag === "ModelCallMetered" ? metered.inputTokens : undefined, {
        value: 1234,
        label: "reported",
        source: "provider",
      });
      // The teacher's reference has no price: no cost.
      yield* Effect.flatMap(gateway, (g) => g.run(extraction(jobId, imageId, "extract/teacher", "teacher")));
      const costs = (yield* eventsOfJob(jobId)).flatMap((e) => (e._tag === "ModelCallMetered" ? [e.cost] : []));
      assert.strictEqual(costs.length, 2);
      assert.isUndefined(costs[1]);
    }).pipe(Effect.provide(gatewayEnv({ scripted: double.slot })));
  });

  it.effect("REQ-353: a provider failure is sealed: a tag on the counter and the span, its text nowhere", () => {
    const jobId = newJobId();
    const tracing = recordingTracing(true);
    const logs = capturingLogs();
    const failing = capturingProvider({
      generateText: () => Effect.fail(providerFailure(SECRET)),
      decide: () => Effect.fail(providerFailure(SECRET)),
    });
    return freshRegistry(
      Effect.gen(function* () {
        const g = yield* gateway;
        const result = yield* g.run(decision(jobId));
        assert.deepStrictEqual(result.ending, { _tag: "CallFailed" });
        const scoreError = yield* Effect.flip(
          g.score({
            subject: jobSubject(jobId),
            step: "intake",
            purpose: "live",
            definition: Decision.make({
              input: Schema.Struct({ text: Schema.String }),
              decisions: { legible: Decision.probability({ instructions: "Legible" }) },
            }),
            input: () => ({ text: "no image" }),
          }),
        );
        assert.instanceOf(scoreError, ScoringFailed);
        assert.deepStrictEqual(Object.keys(scoreError), ["_tag"]);
        assert.strictEqual(yield* counter("kernel_sealed_failures_total", { site: "gateway", reason: "AiError" }), 2);
        assert.strictEqual(yield* counter("kernel_calls_total", { result: "failed" }), 2);
        const spans = tracing.exported();
        const gatewaySpans = spans.filter((span) => span.name === "gateway.call");
        assert.strictEqual(gatewaySpans.length, 2);
        for (const span of gatewaySpans) assert.strictEqual(span.attributes[ATTR_FAILURE_REASON], "AiError");
        // The scoring call's library span is exported too (story 88), scrubbed to its type by the processor.
        const decisionSpans = spans.filter((span) => span.name === "DecisionModel.decideSettled");
        assert.strictEqual(decisionSpans.length, 1);
        assert.isTrue(decisionSpans[0]?.hasParent);
        assert.strictEqual(decisionSpans[0]?.statusCode, 2);
        assert.strictEqual(decisionSpans[0]?.statusMessage, "effect/ai/AiError/AiError");
        const stored = yield* eventsOfJob(jobId);
        assert.deepStrictEqual(
          stored.map((e) => e._tag),
          ["RunStarted", "ModelCallStarted", "ModelCallFailed", "RunEnded", "ModelCallStarted", "ModelCallFailed"],
        );
        const sinks = [
          yield* payloadsOfJob(jobId),
          spans.map(everythingTheExporterShips).join("\n"),
          logs.lines.join("\n"),
          JSON.stringify(result),
          JSON.stringify(scoreError),
        ];
        for (const sink of sinks) expect(sink).not.toContain(SECRET);
      }).pipe(Effect.provide(Layer.mergeAll(gatewayEnv({ scripted: failing.slot }), tracing.layer, logs.layer))),
    );
  });

  it.effect("control: without the redacting processor, the library's scoring span carries the provider text", () => {
    const tracing = recordingTracing(false);
    const failing = capturingProvider({ decide: () => Effect.fail(providerFailure(SECRET)) });
    return Effect.gen(function* () {
      yield* Effect.exit(
        DecisionModel.decideSettled(
          Decision.make({
            input: Schema.Struct({ text: Schema.String }),
            decisions: { legible: Decision.probability({ instructions: "Legible" }) },
          }),
          { input: { text: "no image" } },
        ).pipe(Effect.provide(failing.slot("test-scoring-model", {}))),
      );
      const spans = tracing.exported();
      assert.isTrue(spans.some((span) => span.name === "DecisionModel.decideSettled"));
      expect(spans.map(everythingTheExporterShips).join("\n")).toContain(SECRET);
    }).pipe(Effect.provide(tracing.layer));
  });

  it.effect("a repeat of a logical key keeps the stored run id and answers with the stored ending", () => {
    const jobId = newJobId();
    const key = { executionId: uuid7(), stepName: "decide/student" };
    const failing = capturingProvider({ generateText: () => Effect.fail(providerFailure("boom")) });
    return Effect.gen(function* () {
      const first = yield* Effect.flatMap(gateway, (g) => g.run({ ...decision(jobId), key }));
      // The default double answers a reading, which a decision run cannot decode.
      assert.strictEqual(first.ending._tag, "MalformedOutput");
      const again = yield* Effect.flatMap(gateway, (g) => g.run({ ...decision(jobId), key })).pipe(
        Effect.provide(gatewayEnv({ scripted: failing.slot })),
      );
      assert.strictEqual(again.runId, first.runId);
      assert.deepStrictEqual(again.ending, first.ending);
      // The second call is a second billed call: its own events, under the first run's id.
      assert.deepStrictEqual(yield* tagsOfJob(jobId), [
        "RunStarted",
        "ModelCallStarted",
        "ModelCallMetered",
        "RunEnded",
        "ModelCallStarted",
        "ModelCallFailed",
      ]);
    }).pipe(Effect.provide(gatewayEnv({ scripted: capturingProvider().slot })));
  });

  it.effect("REQ-145: a scoring call returns the typed probability and label", () => {
    const jobId = newJobId();
    const bytes = imageBytes("req-145");
    const imageId = sha256(bytes);
    return Effect.gen(function* () {
      yield* storeImage(bytes);
      const result = yield* Effect.flatMap(gateway, (g) => g.score(scoreRequest(jobId, imageId)));
      assert.strictEqual(result.answers.legible.probability, 0.95);
      assert.strictEqual(result.answers.category.label, "special");
    }).pipe(Effect.provide(gatewayEnv({ scripted: scriptedLayer, rows: [rowFor(imageId)] })));
  });

  it.effect("REQ-145: an unanswered decision is metered, then refused with ScoringOutputInvalid", () => {
    const jobId = newJobId();
    const bytes = imageBytes("req-145-unanswered");
    const imageId = sha256(bytes);
    return Effect.gen(function* () {
      yield* storeImage(bytes);
      const error = yield* Effect.flip(Effect.flatMap(gateway, (g) => g.score(scoreRequest(jobId, imageId))));
      assert.instanceOf(error, ScoringOutputInvalid);
      assert.deepStrictEqual(Object.keys(error), ["_tag"]);
      assert.deepStrictEqual(yield* tagsOfJob(jobId), ["ModelCallStarted", "ModelCallMetered"]);
    }).pipe(
      Effect.provide(
        gatewayEnv({ scripted: scriptedLayer, rows: [rowFor(imageId, { legible: { _tag: "NoAnswer" } })] }),
      ),
    );
  });

  it.effect("REQ-146: a scoring call records its call events and no run event", () => {
    const jobId = newJobId();
    const bytes = imageBytes("req-146");
    const imageId = sha256(bytes);
    return Effect.gen(function* () {
      yield* storeImage(bytes);
      const result = yield* Effect.flatMap(gateway, (g) => g.score(scoreRequest(jobId, imageId)));
      const stored = yield* eventsOfJob(jobId);
      assert.deepStrictEqual(
        stored.map((e) => e._tag),
        ["ModelCallStarted", "ModelCallMetered"],
      );
      const started = stored[0];
      assert.isTrue(started?._tag === "ModelCallStarted" && started.scoring && started.callId === result.callId);
      assert.isTrue(started?._tag === "ModelCallStarted" && !("runId" in started));
    }).pipe(Effect.provide(gatewayEnv({ scripted: scriptedLayer, rows: [rowFor(imageId)] })));
  });

  it.effect("INV-7: a call interrupted after ModelCallStarted leaves no end event", () => {
    const jobId = newJobId();
    return Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const hanging = capturingProvider({
        generateText: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
      });
      yield* Effect.gen(function* () {
        const g = yield* gateway;
        const fiber = yield* Effect.forkChild(g.run(decision(jobId)));
        yield* Deferred.await(entered);
        yield* Fiber.interrupt(fiber);
      }).pipe(Effect.provide(gatewayEnv({ scripted: hanging.slot })));
      assert.deepStrictEqual(yield* tagsOfJob(jobId), ["RunStarted", "ModelCallStarted"]);
    }).pipe(Effect.provide(gatewayEnv({})));
  });
});
