/**
 * The Bedrock provider and the daily cap through `Gateway` (story 27): REQ-143 (an extraction on Bedrock, metered with
 * the provider's usage), REQ-144 (a provider failure sealed), REQ-147 (the cap, below it, a scripted call, the day
 * boundary, a scoring call at the cap) and REQ-487 (Bedrock's null optional key, and the strict re-decode).
 *
 * The real `@effect/ai-amazon-bedrock` provider runs over the in-process stub of `@kernel/test-utils/bedrockStub`
 * through `GatewayOptions.providers`, with placeholder keys: no request leaves the process. Every test shares the
 * file's database, so each one moves the test clock to a UTC day of its own (`atDay`): spend seeded for one test never
 * caps another. The day after the boundary test's (day 7) is left free for it.
 */
import { assert, expect, layer } from "@effect/vitest";
import { Db, type DbShape } from "@kernel/db/Db";
import { type ImageId, JobId } from "@kernel/domain/ids";
import { type ModelReference, WorkingDay } from "@kernel/domain/vocabulary";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { ProviderUnavailable, ScoringFailed } from "@kernel/kernel/gateway/errors";
import { Gateway, gatewayOf } from "@kernel/kernel/gateway/Gateway";
import { type PriceList, PriceLists } from "@kernel/kernel/gateway/priceList";
import type { ProviderLayer, ProviderOverrides } from "@kernel/kernel/gateway/providers";
import { bedrockModels } from "@kernel/kernel/gateway/providers/bedrock";
import { packLayer } from "@kernel/kernel/pack";
import { Record, recordOf } from "@kernel/kernel/record/Record";
import { Settings } from "@kernel/kernel/settings/Settings";
import { defaultSettingValues } from "@kernel/kernel/settings/SettingValues";
import { imageOf, intakeDefinition } from "@kernel/kernel/workflows/scoring";
import { everythingTheExporterShips, recordingTracing } from "@kernel/observability/spans/spanRecorder";
import { errorResponse, objectAnswer, stubBedrock } from "@kernel/test-utils/bedrockStub";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { stubBundleVersion, stubModels, stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { Cause, ConfigProvider, Effect, Layer, Logger } from "effect";
import { LanguageModel } from "effect/ai";
import { TestClock } from "effect/testing";
import {
  atDay,
  bedrockOver,
  bedrockReference,
  converseOf,
  imageBlocksOf,
  priceListVersionId,
  pricesOf,
  seedSpend,
  sha256OfBase64,
  stubApiKeyConfig,
  stubConfig,
  textFormatOf,
} from "./bedrockSupport.js";
import { capturingProvider } from "./doubles.js";
import { syntheticPng } from "./fixtures/syntheticPng.js";

type Stub = typeof stubPack;

const record = recordOf<Stub>();
const gateway = gatewayOf<Stub>();

const newJobId = () => JobId.make(Bun.randomUUIDv7());
const jobSubject = (jobId: JobId) => ({ _tag: "Job" as const, jobId });

/** The default cap, 20 USD. */
const CAP = defaultSettingValues.dailyCapMicroUsd;

/** The gateway over the file's database: the student's model is `student`, the Bedrock slot is `providers`. */
const gatewayEnv = (a: {
  readonly mode: "live" | "simulation";
  readonly student?: ModelReference;
  readonly scoring?: ModelReference;
  readonly providers?: ProviderOverrides;
  readonly scripted?: ProviderLayer<never>;
  readonly prices?: PriceList;
  /** A `Db` for the gateway only; Record keeps the file's own. */
  readonly gatewayDb?: Layer.Layer<Db, never, Db>;
}) => {
  const base = Layer.mergeAll(Calendar.fixed(WorkingDay.make(3)), packLayer(stubPack));
  const services = Layer.mergeAll(
    Record.layer,
    Settings.fixed({
      bundle: {
        ...stubBundleVersion,
        bundle: { ...stubBundleVersion.bundle, model: a.student ?? bedrockReference },
      },
      policy: stubPolicyVersion,
      models: { ...stubModels, ...(a.scoring === undefined ? {} : { scoring: a.scoring }) },
    }),
    PriceLists.fixed(a.prices ?? pricesOf(bedrockReference)),
  ).pipe(Layer.provideMerge(base));
  const gatewayLayer = Gateway.layer({
    mode: a.mode,
    ...(a.providers === undefined ? {} : { providers: a.providers }),
    ...(a.scripted === undefined ? {} : { scripted: a.scripted }),
  });
  const withDb = a.gatewayDb === undefined ? gatewayLayer : gatewayLayer.pipe(Layer.provide(a.gatewayDb));
  return withDb.pipe(Layer.provideMerge(services));
};

const storePng = (seed: number) =>
  Effect.gen(function* () {
    const bytes = syntheticPng(seed);
    const imageId = yield* Effect.flatMap(record, (r) => r.storeImage(bytes, "image/png"));
    return { bytes, imageId };
  });

const eventsOfJob = (jobId: JobId) =>
  Effect.flatMap(record, (r) => Effect.map(r.eventsOfJob(jobId), (stored) => stored.map((s) => s.event)));

const tagsOf = (events: ReadonlyArray<{ readonly _tag: string }>) => events.map((e) => e._tag);

const extraction = (jobId: JobId, imageId: ImageId, level: "student" | "teacher" = "student") => ({
  identity: "extraction" as const,
  input: { jobId, imageId, budgetLimit: 50_000 },
  images: [imageId],
  level,
  purpose: "live" as const,
  subject: jobSubject(jobId),
  step: `extract/${level}`,
});

const decision = (jobId: JobId) => ({
  identity: "decision" as const,
  input: {
    jobId,
    topic: "books",
    size: 3,
    policyVersionId: stubPolicyVersion.policyVersionId,
    precedentIds: [],
    budgetLimit: 50_000,
  },
  level: "student" as const,
  purpose: "live" as const,
  subject: jobSubject(jobId),
  step: "decide/student",
});

const reading =
  (usage = { inputTokens: 1_234, outputTokens: 567 }) =>
  () =>
    objectAnswer({ topic: "books", size: 3 }, usage);

const capturingLogs = () => {
  const lines: Array<string> = [];
  return { lines, layer: Logger.layer([Logger.map(Logger.formatLogFmt, (line) => void lines.push(line))]) };
};

/** A `Db` for the gateway that counts the queries it starts (`select`) and runs them on the file's database. */
const countingDb = () => {
  const counted = { selects: 0 };
  const layer = Layer.effect(
    Db,
    Effect.gen(function* () {
      const db = yield* Db;
      return new Proxy(db, {
        get: (target, property, receiver) => {
          if (property === "select") counted.selects += 1;
          return Reflect.get(target, property, receiver);
        },
      }) as DbShape;
    }),
  );
  return { counted, layer };
};

layer(freshDatabaseLayer("gateway_bedrock"), { timeout: 120_000 })("Gateway through Bedrock", (it) => {
  it.effect("REQ-143: an extraction sends a Converse image block and is metered with reported usage", () => {
    const jobId = newJobId();
    const stub = stubBedrock(reading());
    return Effect.gen(function* () {
      yield* atDay(1);
      const { imageId } = yield* storePng(21);
      const result = yield* Effect.flatMap(gateway, (g) => g.run(extraction(jobId, imageId)));
      assert.deepStrictEqual(result.ending, { _tag: "Proposed", proposal: { topic: "books", size: 3 } });

      assert.strictEqual(stub.requests.length, 1);
      const request = stub.requests[0];
      if (request === undefined) return;
      const [image] = imageBlocksOf(request);
      assert.strictEqual(image?.format, "png");
      assert.strictEqual(sha256OfBase64(image?.source.bytes ?? ""), imageId);
      const body = converseOf(request);
      assert.isUndefined(body.toolConfig);
      assert.strictEqual(textFormatOf(request)?.name, "StubReading");
      // The default run budget, 50,000 micro-USD, buys 3,333 output tokens at 15 USD per million (under 64,000).
      assert.strictEqual(body.inferenceConfig?.maxTokens, 3_333);

      const stored = yield* eventsOfJob(jobId);
      assert.deepStrictEqual(tagsOf(stored), ["RunStarted", "ModelCallStarted", "ModelCallMetered", "RunEnded"]);
      const metered = stored[2];
      assert.deepStrictEqual(metered, {
        _tag: "ModelCallMetered",
        callId: result.callId,
        purpose: "live",
        inputTokens: { value: 1_234, label: "reported", source: "provider" },
        outputTokens: { value: 567, label: "reported", source: "provider" },
        // 1,234 x 3 + 567 x 15 = 12,207 micro-USD.
        cost: { microUsd: 12_207, label: "converted", priceListVersionId },
        providerReported: true,
      });
      const started = stored[1];
      assert.deepStrictEqual(started?._tag === "ModelCallStarted" ? started.model : undefined, bedrockReference);
    }).pipe(Effect.provide(gatewayEnv({ mode: "live", providers: bedrockOver(stub) })));
  });

  it.effect("REQ-144: a 400 with a planted secret ends CallFailed{provider}; the secret leaves nothing", () => {
    const jobId = newJobId();
    const SECRET = `PLANTED-bedrock-secret-${Bun.randomUUIDv7().slice(-12)}`;
    const stub = stubBedrock(() => errorResponse(400, `Malformed input request: ${SECRET}`));
    const tracing = recordingTracing(true);
    const logs = capturingLogs();
    return Effect.gen(function* () {
      yield* atDay(2);
      const { imageId } = yield* storePng(22);
      const result = yield* Effect.flatMap(gateway, (g) => g.run(extraction(jobId, imageId)));
      assert.deepStrictEqual(result.ending, { _tag: "CallFailed" });
      // Not transient: one attempt.
      assert.strictEqual(stub.requests.length, 1);
      const stored = yield* eventsOfJob(jobId);
      assert.deepStrictEqual(tagsOf(stored), ["RunStarted", "ModelCallStarted", "ModelCallFailed", "RunEnded"]);
      const failed = stored[2];
      assert.isTrue(failed?._tag === "ModelCallFailed" && failed.failure === "provider");

      const spans = tracing.exported();
      assert.isTrue(
        spans.some((span) => span.name === "gateway.call"),
        "the gateway's span was exported",
      );
      assert.isTrue(spans.length > 1, "the library's spans were exported too");
      for (const span of spans) expect(everythingTheExporterShips(span), span.name).not.toContain(SECRET);
      expect(JSON.stringify(stored)).not.toContain(SECRET);
      expect(JSON.stringify(result)).not.toContain(SECRET);
      // What a caller would log of the outcome: the run's result. The log sink must hold a line before its absence counts.
      yield* Effect.logWarning("bedrock run ended", result);
      assert.isTrue(logs.lines.length > 0, "a log line was captured");
      expect(logs.lines.join("\n")).not.toContain(SECRET);

      // Control: the binding's own error, outside the gateway, holds the secret.
      const layerOf = yield* bedrockModels({ config: stubConfig(), http: stub.layer });
      const raw = yield* Effect.flip(
        LanguageModel.generateObject({ prompt: "x", schema: stubPack.schemas.extraction.proposal }).pipe(
          Effect.provide(layerOf(bedrockReference.modelId, {})),
        ),
      );
      expect(`${JSON.stringify(raw)} ${raw.message}`).toContain(SECRET);
    }).pipe(
      Effect.provide(
        gatewayEnv({ mode: "live", providers: bedrockOver(stub) }).pipe(
          Layer.provideMerge(Layer.mergeAll(tracing.layer, logs.layer)),
        ),
      ),
    );
  });

  it.effect("REQ-144, api-key mode: the Bedrock API key leaves no event, span, log or result on a failed call", () => {
    const jobId = newJobId();
    const API_KEY = `PLANTED-bedrock-api-key-${Bun.randomUUIDv7().slice(-12)}`;
    const stub = stubBedrock(() => errorResponse(400, "Malformed input request"));
    const tracing = recordingTracing(true);
    const logs = capturingLogs();
    return Effect.gen(function* () {
      yield* atDay(11);
      const { imageId } = yield* storePng(29);
      const result = yield* Effect.flatMap(gateway, (g) => g.run(extraction(jobId, imageId)));
      assert.deepStrictEqual(result.ending, { _tag: "CallFailed" });
      // Control: the request on the wire carried the key as a bearer token.
      assert.strictEqual(stub.requests.length, 1);
      assert.isTrue(stub.requests[0]?.headers.authorization === `Bearer ${API_KEY}`, "the key was sent");
      const stored = yield* eventsOfJob(jobId);
      assert.deepStrictEqual(tagsOf(stored), ["RunStarted", "ModelCallStarted", "ModelCallFailed", "RunEnded"]);
      const spans = tracing.exported();
      assert.isTrue(
        spans.some((span) => span.name === "gateway.call"),
        "the gateway's span was exported",
      );
      for (const span of spans) expect(everythingTheExporterShips(span), span.name).not.toContain(API_KEY);
      expect(JSON.stringify(stored)).not.toContain(API_KEY);
      expect(JSON.stringify(result)).not.toContain(API_KEY);
      yield* Effect.logWarning("bedrock run ended", result);
      assert.isTrue(logs.lines.length > 0, "a log line was captured");
      expect(logs.lines.join("\n")).not.toContain(API_KEY);
      // The binding's own error, which carries the request, holds no key either: its headers are redacted.
      const layerOf = yield* bedrockModels({ config: stubApiKeyConfig(API_KEY), http: stub.layer });
      const raw = yield* Effect.flip(
        LanguageModel.generateObject({ prompt: "x", schema: stubPack.schemas.extraction.proposal }).pipe(
          Effect.provide(layerOf(bedrockReference.modelId, {})),
        ),
      );
      expect(`${JSON.stringify(raw)} ${raw.message} ${Cause.pretty(Cause.fail(raw))}`).not.toContain(API_KEY);
    }).pipe(
      Effect.provide(
        gatewayEnv({ mode: "live", providers: bedrockOver(stub, stubApiKeyConfig(API_KEY)) }).pipe(
          Layer.provideMerge(Layer.mergeAll(tracing.layer, logs.layer)),
        ),
      ),
    );
  });

  it.effect("REQ-147: at the cap a Bedrock call is refused with no request; a scripted call is metered", () => {
    const jobId = newJobId();
    const stub = stubBedrock(reading());
    const scripted = capturingProvider();
    return Effect.gen(function* () {
      yield* atDay(3);
      yield* seedSpend({ jobId: newJobId(), microUsd: CAP, reference: bedrockReference });
      const { imageId } = yield* storePng(23);
      const g = yield* gateway;
      const refused = yield* g.run(extraction(jobId, imageId));
      assert.deepStrictEqual(refused.ending, { _tag: "CallFailed" });
      assert.strictEqual(stub.requests.length, 0, "the provider got no request");
      const stored = yield* eventsOfJob(jobId);
      // Not retried: one call.
      assert.deepStrictEqual(tagsOf(stored), ["RunStarted", "ModelCallStarted", "ModelCallFailed", "RunEnded"]);
      const failed = stored[2];
      assert.isTrue(failed?._tag === "ModelCallFailed" && failed.failure === "daily-cap");
      assert.isTrue(stored[1]?._tag === "ModelCallStarted" && stored[1].callId === refused.callId);

      // The teacher's reference is scripted: the same state, metered.
      const scriptedJob = newJobId();
      const passed = yield* g.run(extraction(scriptedJob, imageId, "teacher"));
      assert.strictEqual(passed.ending._tag, "Proposed");
      assert.deepStrictEqual(tagsOf(yield* eventsOfJob(scriptedJob)), [
        "RunStarted",
        "ModelCallStarted",
        "ModelCallMetered",
        "RunEnded",
      ]);
      assert.strictEqual(scripted.captured.language.length, 1);
    }).pipe(Effect.provide(gatewayEnv({ mode: "simulation", providers: bedrockOver(stub), scripted: scripted.slot })));
  });

  it.effect("REQ-147: below the cap (19.99 USD) the Bedrock call passes and is metered", () => {
    const jobId = newJobId();
    const stub = stubBedrock(reading());
    return Effect.gen(function* () {
      yield* atDay(4);
      yield* seedSpend({ jobId: newJobId(), microUsd: 19_990_000, reference: bedrockReference });
      const { imageId } = yield* storePng(24);
      const result = yield* Effect.flatMap(gateway, (g) => g.run(extraction(jobId, imageId)));
      assert.strictEqual(result.ending._tag, "Proposed");
      assert.strictEqual(stub.requests.length, 1);
      assert.include(tagsOf(yield* eventsOfJob(jobId)), "ModelCallMetered");
    }).pipe(Effect.provide(gatewayEnv({ mode: "live", providers: bedrockOver(stub) })));
  });

  it.effect("REQ-147: a scripted reference never queries the day's sum (counting Db); Bedrock does", () => {
    const stub = stubBedrock(reading());
    const scripted = capturingProvider();
    const counting = countingDb();
    return Effect.gen(function* () {
      yield* atDay(5);
      // Any spend, even past the cap, and scripted spend counts for nothing.
      yield* seedSpend({ jobId: newJobId(), microUsd: CAP * 2, reference: stubModels.teacher });
      yield* seedSpend({ jobId: newJobId(), microUsd: CAP, reference: bedrockReference });
      const { imageId } = yield* storePng(25);
      const g = yield* gateway;
      const jobId = newJobId();
      const result = yield* g.run(extraction(jobId, imageId, "teacher"));
      assert.strictEqual(result.ending._tag, "Proposed");
      assert.include(tagsOf(yield* eventsOfJob(jobId)), "ModelCallMetered");
      assert.strictEqual(counting.counted.selects, 0, "no query for a scripted reference");
      // Control: the spy sees the Bedrock call's query.
      yield* g.run(extraction(newJobId(), imageId));
      assert.isAtLeast(counting.counted.selects, 1);
      assert.strictEqual(stub.requests.length, 0, "the seeded Bedrock spend reached the cap");
    }).pipe(
      Effect.provide(
        gatewayEnv({
          mode: "simulation",
          providers: bedrockOver(stub),
          scripted: scripted.slot,
          gatewayDb: counting.layer,
        }),
      ),
    );
  });

  it.effect("REQ-147: spend stamped 23:59 UTC yesterday does not count today", () => {
    const jobId = newJobId();
    const stub = stubBedrock(reading());
    return Effect.gen(function* () {
      yield* atDay(6, 23 * 60 + 59);
      yield* seedSpend({ jobId: newJobId(), microUsd: CAP, reference: bedrockReference });
      const { imageId } = yield* storePng(26);
      // The same moment refuses; two minutes later it is the next UTC day.
      const refused = yield* Effect.flatMap(gateway, (g) => g.run(extraction(newJobId(), imageId)));
      assert.deepStrictEqual(refused.ending, { _tag: "CallFailed" });
      yield* TestClock.adjust("2 minutes");
      const result = yield* Effect.flatMap(gateway, (g) => g.run(extraction(jobId, imageId)));
      assert.strictEqual(result.ending._tag, "Proposed");
      assert.strictEqual(stub.requests.length, 1);
    }).pipe(Effect.provide(gatewayEnv({ mode: "live", providers: bedrockOver(stub) })));
  });

  it.effect("REQ-147: a non-scripted scoring call at the cap is ModelCallFailed{daily-cap}, ScoringFailed", () => {
    const jobId = newJobId();
    const scoring = capturingProvider();
    const scoringReference: ModelReference = { provider: "typesafe", modelId: "test-jev" };
    return Effect.gen(function* () {
      yield* atDay(8);
      yield* seedSpend({ jobId: newJobId(), microUsd: CAP, reference: bedrockReference });
      const { imageId } = yield* storePng(27);
      const error = yield* Effect.flip(
        Effect.flatMap(gateway, (g) =>
          g.score({
            subject: jobSubject(jobId),
            step: "intake",
            purpose: "live",
            definition: intakeDefinition,
            images: [imageId],
            input: (images) => ({ image: imageOf(images) }),
          }),
        ),
      );
      assert.instanceOf(error, ScoringFailed);
      assert.deepStrictEqual(Object.keys(error), ["_tag"]);
      const stored = yield* eventsOfJob(jobId);
      assert.deepStrictEqual(tagsOf(stored), ["ModelCallStarted", "ModelCallFailed"]);
      assert.isTrue(stored[1]?._tag === "ModelCallFailed" && stored[1].failure === "daily-cap");
      assert.strictEqual(scoring.captured.decision.length, 0, "the scoring provider got no request");
    }).pipe(
      Effect.provide(
        gatewayEnv({
          mode: "live",
          scoring: scoringReference,
          providers: { typesafe: Effect.succeed(scoring.slot) },
        }),
      ),
    );
  });

  it.effect("a Bedrock config that does not read is ProviderUnavailable, with no event and no request", () => {
    const jobId = newJobId();
    return Effect.gen(function* () {
      const { imageId } = yield* storePng(28);
      // The default registry entry (no override): explicit mode without keys dies in the config layer.
      const error = yield* Effect.flip(Effect.flatMap(gateway, (g) => g.run(extraction(jobId, imageId)))).pipe(
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { BEDROCK_CREDENTIALS_MODE: "explicit" } }))),
      );
      assert.instanceOf(error, ProviderUnavailable);
      assert.deepStrictEqual(yield* eventsOfJob(jobId), []);
    }).pipe(Effect.provide(gatewayEnv({ mode: "live" })));
  });

  it.effect("REQ-487: a decision answering precedent: null is Proposed with no precedent key", () => {
    const jobId = newJobId();
    const ruling = { outcome: "yes", ruleId: "r1", reason: "Rule r1 covers books.", confidence: 0.9 };
    const stub = stubBedrock(() => objectAnswer({ ...ruling, precedent: null }));
    return Effect.gen(function* () {
      yield* atDay(9);
      const result = yield* Effect.flatMap(gateway, (g) => g.run(decision(jobId)));
      assert.strictEqual(result.ending._tag, "Proposed");
      if (result.ending._tag !== "Proposed") return;
      assert.deepStrictEqual(result.ending.proposal, ruling);
      assert.isFalse(Object.hasOwn(result.ending.proposal, "precedent"));
      const stored = yield* eventsOfJob(jobId);
      const ended = stored.find((e) => e._tag === "RunEnded");
      assert.isTrue(ended?._tag === "RunEnded" && ended.ending._tag === "Proposed");
      if (ended?._tag !== "RunEnded" || ended.ending._tag !== "Proposed") return;
      assert.isFalse(Object.hasOwn(ended.ending.proposal as object, "precedent"));
      // The pack's reason check reads the stored proposal.
      const check = stubPack.reasonCheck({
        fields: { topic: "books", size: 3 },
        policy: stubPolicyVersion.policy,
        proposal: ended.ending.proposal as typeof ruling & { readonly outcome: "yes" },
      } as never);
      assert.isTrue(check.passed);
      // The request asked for the object natively (no forced tool), with the optional key required and nullable.
      const request = stub.requests[0];
      assert.isDefined(request);
      if (request !== undefined) {
        assert.isUndefined(converseOf(request).toolConfig);
        const format = textFormatOf(request);
        assert.strictEqual(format?.name, "StubRuling");
        assert.include(format?.schema.required ?? [], "precedent");
      }
    }).pipe(Effect.provide(gatewayEnv({ mode: "live", providers: bedrockOver(stub) })));
  });

  for (const [label, answer] of [
    ["an excess key", { extra: "not in the Schema" }],
    ["a value the Schema refuses", { outcome: "maybe" }],
  ] as const) {
    it.effect(`REQ-487: ${label} under strict is MalformedOutput, metered`, () => {
      const jobId = newJobId();
      const ruling = {
        outcome: "yes",
        ruleId: "r1",
        reason: "Rule r1 covers books.",
        confidence: 0.9,
        precedent: null,
      };
      const stub = stubBedrock(() => objectAnswer({ ...ruling, ...answer }, { inputTokens: 100, outputTokens: 10 }));
      return Effect.gen(function* () {
        yield* atDay(10);
        const result = yield* Effect.flatMap(gateway, (g) => g.run(decision(jobId)));
        assert.deepStrictEqual(result.ending, { _tag: "MalformedOutput" });
        const stored = yield* eventsOfJob(jobId);
        assert.deepStrictEqual(tagsOf(stored), ["RunStarted", "ModelCallStarted", "ModelCallMetered", "RunEnded"]);
        const metered = stored[2];
        assert.isTrue(metered?._tag === "ModelCallMetered" && metered.providerReported);
        assert.isDefined(metered?._tag === "ModelCallMetered" ? metered.cost : undefined, "converted cost");
      }).pipe(Effect.provide(gatewayEnv({ mode: "live", providers: bedrockOver(stub) })));
    });
  }
});
