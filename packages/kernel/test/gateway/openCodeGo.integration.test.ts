/**
 * The OpenCode Go provider through `Gateway` (story 63): every REQ-233 row (wire shape, session per run, typed answer
 * metered, codec, refusal, HTTP failures sealed, rate limit retried, no key), REQ-234 (the teacher moved by a logged
 * operator change through real Settings) and the REQ-591 money row (list-price-equivalent money carries its basis).
 *
 * The real `@effect/ai-openai-compat` provider runs over the in-process stub of `openCodeGoStub.ts` through
 * `GatewayOptions.providers`, with the placeholder key `stub-opencode-key`: no request leaves the process. Model ids
 * live in tests only (INV-10).
 */
import { assert, expect, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { operatorChanges } from "@kernel/db/schema/settings";
import { type ImageId, JobId, PriceListVersionId, UserId } from "@kernel/domain/ids";
import { WorkingDay } from "@kernel/domain/vocabulary";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { ProviderUnavailable } from "@kernel/kernel/gateway/errors";
import { Gateway, gatewayOf } from "@kernel/kernel/gateway/Gateway";
import { type Price, type PriceList, PriceLists } from "@kernel/kernel/gateway/priceList";
import type { ProviderOverrides } from "@kernel/kernel/gateway/providers";
import { openCodeGo } from "@kernel/kernel/gateway/providers/openCodeGo";
import { packLayer } from "@kernel/kernel/pack";
import { Record, recordOf } from "@kernel/kernel/record/Record";
import { bootstrapDatabase } from "@kernel/kernel/settings/bootstrap";
import { OperatorChanges } from "@kernel/kernel/settings/OperatorChanges";
import { Settings } from "@kernel/kernel/settings/Settings";
import { defaultSettingValues } from "@kernel/kernel/settings/SettingValues";
import { everythingTheExporterShips, recordingTracing } from "@kernel/observability/spans/spanRecorder";
import { type DbServices, freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { stubBundleVersion, stubModels, stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { eq } from "drizzle-orm";
import { ConfigProvider, Effect, Fiber, Layer, Logger } from "effect";
import { LanguageModel } from "effect/ai";
import { TestClock } from "effect/testing";
import pkg from "../../package.json" with { type: "json" };
import { sha256OfBase64 } from "./bedrockSupport.js";
import { syntheticPng } from "./fixtures/syntheticPng.js";
import {
  type ChatBody,
  chatBodyOf,
  chatCompletion,
  errorCompletion,
  goTeacher,
  imageUrlsOf,
  objectCompletion,
  openCodeGoOver,
  openCodeGoOverride,
  STUB_BASE_URL,
  STUB_KEY,
  stubOpenCodeGo,
} from "./openCodeGoStub.js";

type Stub = typeof stubPack;

const record = recordOf<Stub>();
const gateway = gatewayOf<Stub>();

const newJobId = () => JobId.make(Bun.randomUUIDv7());
const jobSubject = (jobId: JobId) => ({ _tag: "Job" as const, jobId });

const priceListVersionId = PriceListVersionId.make("01937a00-0000-7000-8000-0000000000e2");

/** 3 USD per million input tokens and 15 per million output, a maximum output of 64,000, with `basis` if given. */
const goPrice = (basis?: Price["basis"]): Price => ({
  ...goTeacher,
  inputMicroUsdPerMillion: 3_000_000,
  outputMicroUsdPerMillion: 15_000_000,
  maxOutputTokens: 64_000,
  ...(basis === undefined ? {} : { basis }),
});

const listOf = (...prices: ReadonlyArray<Price>): PriceList => ({ priceListVersionId, prices });

/** The gateway over the file's database: the teacher's model is OpenCode Go's, served by `providers`. */
const gatewayEnv = (a: { readonly providers?: ProviderOverrides; readonly prices?: PriceList }) => {
  const base = Layer.mergeAll(Calendar.fixed(WorkingDay.make(3)), packLayer(stubPack));
  const services = Layer.mergeAll(
    Record.layer,
    Settings.fixed({
      bundle: stubBundleVersion,
      policy: stubPolicyVersion,
      models: { ...stubModels, teacher: goTeacher },
    }),
    PriceLists.fixed(a.prices ?? listOf(goPrice())),
  ).pipe(Layer.provideMerge(base));
  return Gateway.layer({ mode: "live", ...(a.providers === undefined ? {} : { providers: a.providers }) }).pipe(
    Layer.provideMerge(services),
  );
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

const extraction = (jobId: JobId, imageId: ImageId) => ({
  identity: "extraction" as const,
  input: { jobId, imageId, budgetLimit: 50_000 },
  images: [imageId],
  level: "teacher" as const,
  purpose: "live" as const,
  subject: jobSubject(jobId),
  step: "extract/teacher",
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
  level: "teacher" as const,
  purpose: "live" as const,
  subject: jobSubject(jobId),
  step: "decide/teacher",
});

const aRuling = { outcome: "yes" as const, ruleId: "r1", reason: "Rule r1 covers books.", confidence: 0.9 };

const capturingLogs = () => {
  const lines: Array<string> = [];
  return { lines, layer: Logger.layer([Logger.map(Logger.formatLogFmt, (line) => void lines.push(line))]) };
};

const clockState = TestClock.testClockWith((clock) => Effect.sync(() => clock.stateUnsafe()));
const livePause = TestClock.withLive(Effect.sleep("5 millis"));

/** Drives a forked run through its backoffs: whenever a sleep due within 10 s is pending, the test clock moves to it. */
const driveBackoffs = <A, E>(fiber: Fiber.Fiber<A, E>) =>
  Effect.gen(function* () {
    const passed: Array<number> = [];
    for (let i = 0; i < 4_000; i++) {
      if (fiber.pollUnsafe() !== undefined) return passed;
      const { timestamp, sleeps } = yield* clockState;
      const backoff = sleeps.find(([due]) => due - timestamp <= 10_000);
      if (backoff !== undefined) {
        passed.push(backoff[0] - timestamp);
        yield* TestClock.adjust(backoff[0] - timestamp);
      } else {
        yield* livePause;
      }
    }
    return assert.fail("the run did not finish");
  });

const runIdOf = (events: ReadonlyArray<{ readonly _tag: string }>): string | undefined =>
  (events.find((e) => e._tag === "RunStarted") as { readonly runId?: string } | undefined)?.runId;

layer(freshDatabaseLayer("gateway_opencode_go"), { timeout: 120_000 })("Gateway through OpenCode Go", (it) => {
  it.effect("REQ-233: a teacher extraction's wire shape; the typed answer is metered with reported usage", () => {
    const jobId = newJobId();
    const stub = stubOpenCodeGo(() =>
      objectCompletion({ topic: "books", size: 3 }, { prompt: 1_234, completion: 567 }),
    );
    return Effect.gen(function* () {
      const { imageId } = yield* storePng(41);
      const result = yield* Effect.flatMap(gateway, (g) => g.run(extraction(jobId, imageId)));
      assert.deepStrictEqual(result.ending, { _tag: "Proposed", proposal: { topic: "books", size: 3 } });

      assert.strictEqual(stub.requests.length, 1);
      const request = stub.requests[0];
      if (request === undefined) return;
      assert.strictEqual(request.method, "POST");
      assert.strictEqual(request.url, `${STUB_BASE_URL}/chat/completions`);
      assert.strictEqual(request.headers.authorization, `Bearer ${STUB_KEY}`);
      assert.strictEqual(request.headers["x-opencode-session"], result.runId);
      assert.strictEqual(request.headers["user-agent"], `agent-kernel/${pkg.version}`);
      assert.isUndefined(request.headers.traceparent);
      const body: ChatBody = chatBodyOf(request);
      assert.strictEqual(body.model, "test-teacher-model");
      assert.strictEqual(body.response_format?.type, "json_schema");
      assert.strictEqual(body.response_format?.json_schema?.name, "StubReading");
      assert.isTrue(body.response_format?.json_schema?.strict);
      // The default run budget, 50,000 micro-USD, buys 3,333 output tokens at 15 USD per million (under 64,000).
      assert.strictEqual(body.max_tokens, 3_333);
      const [url] = imageUrlsOf(request);
      assert.match(url ?? "", /^data:image\/png;base64,/);
      assert.strictEqual(sha256OfBase64((url ?? "").slice("data:image/png;base64,".length)), imageId);

      const stored = yield* eventsOfJob(jobId);
      assert.deepStrictEqual(tagsOf(stored), ["RunStarted", "ModelCallStarted", "ModelCallMetered", "RunEnded"]);
      const started = stored[1];
      assert.deepStrictEqual(started?._tag === "ModelCallStarted" ? started.model : undefined, goTeacher);
      assert.deepStrictEqual(stored[2], {
        _tag: "ModelCallMetered",
        callId: result.callId,
        purpose: "live",
        inputTokens: { value: 1_234, label: "reported", source: "provider" },
        outputTokens: { value: 567, label: "reported", source: "provider" },
        // 1,234 x 3 + 567 x 15 = 12,207 micro-USD; a billed entry: no basis key.
        cost: { microUsd: 12_207, label: "converted", priceListVersionId },
        providerReported: true,
      });
    }).pipe(Effect.provide(gatewayEnv({ providers: openCodeGoOverride(stub) })));
  });

  it.effect("REQ-591: a call priced by a list-price-equivalent entry carries the basis on its converted cost", () => {
    const jobId = newJobId();
    const stub = stubOpenCodeGo(() =>
      objectCompletion({ topic: "books", size: 3 }, { prompt: 1_234, completion: 567 }),
    );
    return Effect.gen(function* () {
      const { imageId } = yield* storePng(42);
      const result = yield* Effect.flatMap(gateway, (g) => g.run(extraction(jobId, imageId)));
      assert.strictEqual(result.ending._tag, "Proposed");
      const metered = (yield* eventsOfJob(jobId)).find((e) => e._tag === "ModelCallMetered") as
        | { readonly cost?: unknown }
        | undefined;
      assert.deepStrictEqual(metered?.cost, {
        microUsd: 12_207,
        label: "converted",
        priceListVersionId,
        basis: "list-price equivalent",
      });
    }).pipe(
      Effect.provide(
        gatewayEnv({ providers: openCodeGoOverride(stub), prices: listOf(goPrice("list-price equivalent")) }),
      ),
    );
  });

  it.effect("REQ-233: one session per run: a 500 then an answer share it; a second run carries another", () => {
    const jobId = newJobId();
    const stub = stubOpenCodeGo((_request, index) =>
      index === 0 ? errorCompletion(500, "upstream busy", "server_error") : objectCompletion(aRuling),
    );
    return Effect.gen(function* () {
      const g = yield* gateway;
      const fiber = yield* Effect.forkChild(g.run(decision(jobId)));
      assert.deepStrictEqual(yield* driveBackoffs(fiber), [1_000]);
      const first = yield* Fiber.join(fiber);
      assert.strictEqual(first.ending._tag, "Proposed");
      const stored = yield* eventsOfJob(jobId);
      assert.deepStrictEqual(tagsOf(stored), [
        "RunStarted",
        "ModelCallStarted",
        "ModelCallFailed",
        "ModelCallStarted",
        "ModelCallMetered",
        "RunEnded",
      ]);
      assert.isTrue(stored[2]?._tag === "ModelCallFailed" && stored[2].failure === "transient");
      const sessions = stub.requests.map((r) => r.headers["x-opencode-session"]);
      assert.deepStrictEqual(sessions, [first.runId, first.runId]);
      assert.strictEqual(runIdOf(stored), first.runId);

      const second = yield* g.run(decision(newJobId()));
      assert.strictEqual(second.ending._tag, "Proposed");
      const third = stub.requests[2]?.headers["x-opencode-session"];
      assert.strictEqual(third, second.runId);
      assert.notStrictEqual(third, first.runId);
    }).pipe(Effect.provide(gatewayEnv({ providers: openCodeGoOverride(stub) })));
  });

  it.effect(
    "REQ-233: the codec reads null for an optional key as absent; an excess key is MalformedOutput, metered",
    () => {
      const withNull = newJobId();
      const withExcess = newJobId();
      const stub = stubOpenCodeGo((_request, index) =>
        index === 0
          ? objectCompletion({ ...aRuling, precedent: null })
          : objectCompletion({ ...aRuling, precedent: null, extra: "x" }, { prompt: 11, completion: 5 }),
      );
      return Effect.gen(function* () {
        const g = yield* gateway;
        const read = yield* g.run(decision(withNull));
        assert.deepStrictEqual(read.ending, { _tag: "Proposed", proposal: aRuling });
        const excess = yield* g.run(decision(withExcess));
        assert.deepStrictEqual(excess.ending, { _tag: "MalformedOutput" });
        const stored = yield* eventsOfJob(withExcess);
        assert.deepStrictEqual(tagsOf(stored), ["RunStarted", "ModelCallStarted", "ModelCallMetered", "RunEnded"]);
        const metered = stored[2] as { readonly inputTokens?: { readonly value: number } };
        assert.strictEqual(metered.inputTokens?.value, 11);
      }).pipe(Effect.provide(gatewayEnv({ providers: openCodeGoOverride(stub) })));
    },
  );

  it.effect("REQ-233: a refusal (content null) is MalformedOutput, metered with its usage, not a failure", () => {
    const jobId = newJobId();
    const stub = stubOpenCodeGo(() => chatCompletion(null, { prompt: 21, completion: 4 }, "I cannot help with that."));
    return Effect.gen(function* () {
      const result = yield* Effect.flatMap(gateway, (g) => g.run(decision(jobId)));
      assert.deepStrictEqual(result.ending, { _tag: "MalformedOutput" });
      assert.strictEqual(stub.requests.length, 1);
      const stored = yield* eventsOfJob(jobId);
      assert.deepStrictEqual(tagsOf(stored), ["RunStarted", "ModelCallStarted", "ModelCallMetered", "RunEnded"]);
      const metered = stored[2] as {
        readonly inputTokens?: { readonly value: number };
        readonly outputTokens?: { readonly value: number };
      };
      assert.strictEqual(metered.inputTokens?.value, 21);
      assert.strictEqual(metered.outputTokens?.value, 4);
    }).pipe(Effect.provide(gatewayEnv({ providers: openCodeGoOverride(stub) })));
  });

  for (const [status, type, code] of [
    [400, "invalid_request_error", undefined],
    [401, "invalid_request_error", "invalid_api_key"],
    [429, "insufficient_quota", "insufficient_quota"],
  ] as const) {
    it.effect(
      `REQ-233: a ${status} with a planted secret ends CallFailed{provider}, not retried; the secret leaves nothing`,
      () => {
        const jobId = newJobId();
        const SECRET = `PLANTED-opencode-secret-${Bun.randomUUIDv7().slice(-12)}`;
        const stub = stubOpenCodeGo(() => errorCompletion(status, `Bad request: ${SECRET}`, type, code));
        const tracing = recordingTracing(true);
        const logs = capturingLogs();
        return Effect.gen(function* () {
          const result = yield* Effect.flatMap(gateway, (g) => g.run(decision(jobId)));
          assert.deepStrictEqual(result.ending, { _tag: "CallFailed" });
          assert.strictEqual(stub.requests.length, 1, "not retried");
          const stored = yield* eventsOfJob(jobId);
          assert.deepStrictEqual(tagsOf(stored), ["RunStarted", "ModelCallStarted", "ModelCallFailed", "RunEnded"]);
          const failed = stored[2];
          assert.isTrue(failed?._tag === "ModelCallFailed" && failed.failure === "provider");

          const spans = tracing.exported();
          assert.isTrue(
            spans.some((span) => span.name === "gateway.call"),
            "the gateway's span was exported",
          );
          for (const span of spans) expect(everythingTheExporterShips(span), span.name).not.toContain(SECRET);
          expect(JSON.stringify(stored)).not.toContain(SECRET);
          expect(JSON.stringify(result)).not.toContain(SECRET);
          yield* Effect.logWarning("opencode-go run ended", result);
          assert.isTrue(logs.lines.length > 0, "a log line was captured");
          expect(logs.lines.join("\n")).not.toContain(SECRET);

          // Control: the binding's own error, outside the gateway, holds the secret.
          const raw = yield* Effect.flip(
            LanguageModel.generateObject({ prompt: "x", schema: stubPack.schemas.decision.proposal }).pipe(
              Effect.provide(openCodeGoOver(stub)(goTeacher.modelId, {})),
            ),
          );
          expect(`${JSON.stringify(raw)} ${raw.message}`).toContain(SECRET);
        }).pipe(
          Effect.provide(
            gatewayEnv({ providers: openCodeGoOverride(stub) }).pipe(
              Layer.provideMerge(Layer.mergeAll(tracing.layer, logs.layer)),
            ),
          ),
        );
      },
    );
  }

  it.effect("REQ-233: a 429 without a quota type is transient, retried at most twice", () => {
    const jobId = newJobId();
    const stub = stubOpenCodeGo(() => errorCompletion(429, "slow down", "rate_limit_error"));
    return Effect.gen(function* () {
      const g = yield* gateway;
      const fiber = yield* Effect.forkChild(g.run(decision(jobId)));
      assert.deepStrictEqual(yield* driveBackoffs(fiber), [1_000, 2_000]);
      const result = yield* Fiber.join(fiber);
      assert.deepStrictEqual(result.ending, { _tag: "CallFailed" });
      assert.strictEqual(stub.requests.length, defaultSettingValues.transientRetries + 1);
      const stored = yield* eventsOfJob(jobId);
      const failures = stored.filter((e) => e._tag === "ModelCallFailed");
      assert.strictEqual(failures.length, 3);
      for (const event of failures) assert.isTrue(event._tag === "ModelCallFailed" && event.failure === "transient");
    }).pipe(Effect.provide(gatewayEnv({ providers: openCodeGoOverride(stub) })));
  });

  it.effect(
    "REQ-233: without OPENCODE_GO_API_KEY the registry entry is ProviderUnavailable; nothing is recorded",
    () => {
      const jobId = newJobId();
      return Effect.gen(function* () {
        const error = yield* Effect.flip(Effect.flatMap(gateway, (g) => g.run(decision(jobId))));
        assert.instanceOf(error, ProviderUnavailable);
        assert.deepStrictEqual(Object.keys(error), ["_tag"]);
        assert.deepStrictEqual(yield* eventsOfJob(jobId), []);
      }).pipe(
        Effect.provide(
          // The real entry, read under an environment that holds no key (never the process's own).
          gatewayEnv({
            providers: {
              "opencode-go": openCodeGo.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })))),
            },
          }),
        ),
      );
    },
  );
});

// ── REQ-234: the teacher moved by an operator change, through real Settings ──

const pack = packLayer(stubPack);

const bootstrap = bootstrapDatabase(
  {
    mode: "simulation",
    anchorDate: "2026-11-26",
    student: stubBundleVersion.bundle.model,
    teacher: stubModels.teacher,
    scoring: stubModels.scoring,
    prices: [],
    users: [],
  },
  Effect.succeed(0),
).pipe(Effect.provide(pack));

/** The gateway over real Settings and Calendar on the file's database, OpenCode Go over `stub`. */
const realEnv = (stub: ReturnType<typeof stubOpenCodeGo>) => {
  const deps = Layer.mergeAll(Calendar.layer, pack);
  const services = Layer.mergeAll(
    Record.layer,
    Settings.layer,
    PriceLists.fixed(listOf(goPrice("list-price equivalent"))),
    OperatorChanges.layer.pipe(Layer.provide(Record.layer.pipe(Layer.provideMerge(deps)))),
  ).pipe(Layer.provideMerge(deps));
  return Gateway.layer({ mode: "simulation", providers: openCodeGoOverride(stub) }).pipe(Layer.provideMerge(services));
};

layer(freshDatabaseLayer("teacher_on_opencode_go"), { timeout: 120_000 })(
  "The teacher moved to OpenCode Go (story 63)",
  (it) => {
    const real = <A, E>(name: string, body: () => Effect.Effect<A, E, DbServices>) =>
      it.effect(name, () => TestClock.withLive(body()));

    real("the database is bootstrapped", () =>
      Effect.gen(function* () {
        assert.strictEqual((yield* bootstrap)._tag, "Seeded");
      }),
    );

    real(
      "REQ-234: one operator's logged change moves the teacher; the next teacher run is served by opencode-go",
      () => {
        const stub = stubOpenCodeGo(() => objectCompletion(aRuling, { prompt: 100, completion: 20 }));
        return Effect.gen(function* () {
          const changes = yield* OperatorChanges;
          const operator = UserId.make(Bun.randomUUIDv7());
          const { changeId } = yield* changes.proposeAndApply({
            setting: "teacherModel",
            value: goTeacher,
            who: operator,
            why: "move the teacher to the subscription",
          });

          // The log holds the change: who and why.
          const db = yield* Db;
          const [row] = yield* db.select().from(operatorChanges).where(eq(operatorChanges.id, changeId));
          assert.strictEqual(row?.proposer, `user:${operator}`);
          assert.strictEqual(row?.why, "move the teacher to the subscription");
          assert.isNotNull(row?.appliedAt);
          assert.deepStrictEqual((yield* (yield* Settings).models).teacher, goTeacher);

          const jobId = newJobId();
          const result = yield* Effect.flatMap(gateway, (g) => g.run(decision(jobId)));
          assert.deepStrictEqual(result.ending, { _tag: "Proposed", proposal: aRuling });
          const stored = yield* eventsOfJob(jobId);
          const started = stored.find((e) => e._tag === "ModelCallStarted") as
            | { readonly model: { readonly provider: string; readonly modelId: string } }
            | undefined;
          assert.strictEqual(started?.model.provider, "opencode-go");
          assert.strictEqual(stub.requests.length, 1);
          assert.strictEqual(chatBodyOf(stub.requests[0] as never).model, "test-teacher-model");
          assert.strictEqual(stub.requests[0]?.headers["x-opencode-session"], result.runId);
        }).pipe(Effect.provide(realEnv(stub)));
      },
    );
  },
);
