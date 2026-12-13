/**
 * The gateway's budget stop, timeout and retry against a fresh database (story 15): one test per row of the plan's
 * I/O matrix. Time moves only on the `TestClock`: a test waits (on the live clock, briefly) until the gateway has
 * registered the sleep it means to pass, then adjusts the test clock past it. Nothing really sleeps for a timeout or
 * a backoff.
 */
import { assert, layer } from "@effect/vitest";
import { type ImageId, JobId, PriceListVersionId } from "@kernel/domain/ids";
import { Kind, type ModelReference, WorkingDay } from "@kernel/domain/vocabulary";
import { ATTR_FAILURE_REASON } from "@kernel/durable/seal";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { BudgetLimitMissing, ScoringFailed } from "@kernel/kernel/gateway/errors";
import { Gateway, gatewayOf } from "@kernel/kernel/gateway/Gateway";
import { type PriceList, PriceLists } from "@kernel/kernel/gateway/priceList";
import type { CallLimits, ProviderLayer } from "@kernel/kernel/gateway/providers";
import { packLayer } from "@kernel/kernel/pack";
import { Record, recordOf } from "@kernel/kernel/record/Record";
import { type BundleVersion, Settings } from "@kernel/kernel/settings/Settings";
import { defaultSettingValues, type SettingValues } from "@kernel/kernel/settings/SettingValues";
import { recordingTracing } from "@kernel/observability/spans/spanRecorder";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { type RightAnswerRow, RightAnswers, layer as scriptedLayer } from "@kernel/test-utils/scriptedProvider";
import { stubBundleVersion, stubModels, stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { Deferred, Effect, Fiber, Layer, Metric, Schema } from "effect";
import { Decision } from "effect/ai";
import { TestClock } from "effect/testing";
import {
  answerWith,
  capturingProvider,
  decideNever,
  failingTimes,
  neverAnswers,
  readingAnswer,
  transientFailure,
} from "./doubles.js";

type Stub = typeof stubPack;

const uuid7 = (): string => Bun.randomUUIDv7();
const newJobId = () => JobId.make(uuid7());
const jobSubject = (jobId: JobId) => ({ _tag: "Job" as const, jobId });

const priceListVersionId = PriceListVersionId.make("01937a00-0000-7000-8000-0000000000d1");
const student: ModelReference = stubBundleVersion.bundle.model;
const studentPrice = {
  provider: student.provider,
  modelId: student.modelId,
  inputMicroUsdPerMillion: 3_000_000,
  outputMicroUsdPerMillion: 15_000_000,
  maxOutputTokens: 1_000_000,
};
/** The stub student's scripted reference priced at 3 and 15 micro-USD a token; the teacher unpriced. */
const prices: PriceList = { priceListVersionId, prices: [studentPrice] };

const fullBundle: BundleVersion<Stub> = {
  ...stubBundleVersion,
  bundle: {
    ...stubBundleVersion.bundle,
    instructions: { ...stubBundleVersion.bundle.instructions, distiller: "Merge.", analyst: "Plan the query." },
  },
};

/** The gateway with Record, fixed Settings, prices, the stub pack and a scripted table, over the file's `Db`. */
const gatewayEnv = <R = never>(a: {
  readonly scripted?: ProviderLayer<R>;
  readonly rows?: ReadonlyArray<RightAnswerRow>;
  readonly prices?: PriceList;
  readonly values?: SettingValues;
}) => {
  const base = Layer.mergeAll(Calendar.fixed(WorkingDay.make(3)), packLayer(stubPack));
  const services = Layer.mergeAll(
    Record.layer,
    Settings.fixed({
      bundle: fullBundle,
      policy: stubPolicyVersion,
      models: stubModels,
      ...(a.values === undefined ? {} : { values: a.values }),
    }),
    PriceLists.fixed(a.prices ?? prices),
    RightAnswers.inMemory(a.rows ?? []),
  ).pipe(Layer.provideMerge(base));
  return Gateway.layer({
    mode: "simulation",
    ...(a.scripted === undefined ? {} : { scripted: a.scripted }),
  }).pipe(Layer.provideMerge(services));
};

const record = recordOf<Stub>();
const gateway = gatewayOf<Stub>();

const MARK = new TextEncoder().encode("budget-image");
const imageBytes = (suffix: string) =>
  new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...MARK, ...new TextEncoder().encode(suffix)]);
const sha256 = (bytes: Uint8Array): ImageId => new Bun.CryptoHasher("sha256").update(bytes).digest("hex") as ImageId;
const storeImage = (bytes: Uint8Array) => Effect.flatMap(record, (r) => r.storeImage(bytes, "image/png"));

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

const extraction = (jobId: JobId, imageId: ImageId, budgetLimit: number) =>
  ({
    identity: "extraction",
    input: { jobId, imageId, budgetLimit },
    images: [imageId],
    level: "student",
    purpose: "live",
    subject: jobSubject(jobId),
    step: "extract/student",
  }) as const;

const decision = (jobId: JobId, budgetLimit: number, level: "student" | "teacher" = "student") =>
  ({
    identity: "decision",
    input: {
      jobId,
      topic: "books",
      size: 3,
      policyVersionId: stubPolicyVersion.policyVersionId,
      precedentIds: [],
      budgetLimit,
    },
    level,
    purpose: "live",
    subject: jobSubject(jobId),
    step: level === "student" ? "decide/student" : "decide/teacher",
  }) as const;

const scoreRequest = (jobId: JobId) => ({
  subject: jobSubject(jobId),
  step: "intake",
  purpose: "live" as const,
  definition: Decision.make({
    input: Schema.Struct({ text: Schema.String }),
    decisions: { legible: Decision.probability({ instructions: "Legible" }) },
  }),
  input: () => ({ text: "no image" }),
});

const eventsOfJob = (jobId: JobId) =>
  Effect.flatMap(record, (r) => Effect.map(r.eventsOfJob(jobId), (stored) => stored.map((s) => s.event)));
const tagsOfJob = (jobId: JobId) => Effect.map(eventsOfJob(jobId), (events) => events.map((e) => e._tag));

const counter = (id: string, attributes: { readonly [key: string]: string } = {}) =>
  Effect.map(Metric.snapshot, (snapshots) =>
    snapshots
      .filter((s) => s.id === id)
      .filter((s) => Object.entries(attributes).every(([k, v]) => s.attributes?.[k] === v))
      .reduce((total, s) => total + (s.type === "Counter" ? Number(s.state.count) : 0), 0),
  );

const freshRegistry = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.provideService(effect, Metric.MetricRegistry, new Map());

// ── The test clock ──────────────────────────────────────────────────

const clockState = TestClock.testClockWith((clock) => Effect.sync(() => clock.stateUnsafe()));
const livePause = TestClock.withLive(Effect.sleep("5 millis"));

/** Waits (on the live clock, bounded) until a sleep due exactly `ms` from now is registered on the test clock. */
const awaitSleep = (ms: number) =>
  Effect.gen(function* () {
    for (let i = 0; i < 2_000; i++) {
      const { timestamp, sleeps } = yield* clockState;
      if (sleeps.some(([due]) => due - timestamp === ms)) return;
      yield* livePause;
    }
    return assert.fail(`no sleep of ${ms} ms was registered`);
  });

/**
 * Drives a forked run through its backoffs: whenever a sleep due within `backoffBoundMs` is pending, the test clock
 * moves to it. A call's timeout (60 s and more) is never reached. Returns the backoffs passed, in milliseconds.
 */
const driveBackoffs = <A, E>(fiber: Fiber.Fiber<A, E>, backoffBoundMs = 10_000) =>
  Effect.gen(function* () {
    const passed: Array<number> = [];
    for (let i = 0; i < 4_000; i++) {
      if (fiber.pollUnsafe() !== undefined) return passed;
      const { timestamp, sleeps } = yield* clockState;
      const backoff = sleeps.find(([due]) => due - timestamp <= backoffBoundMs);
      if (backoff !== undefined) {
        passed.push(backoff[0] - timestamp);
        yield* TestClock.adjust(backoff[0] - timestamp);
      } else {
        yield* livePause;
      }
    }
    return assert.fail("the run did not finish");
  });

/** The output caps the attempts' layers were handed; each also carried its run's session (story 63). */
const capsOf = (limits: ReadonlyArray<CallLimits>) => {
  for (const limit of limits) assert.isString(limit.session);
  return limits.map(({ session: _session, ...rest }) => rest);
};

layer(freshDatabaseLayer("gateway_budget"), { timeout: 120_000 })("Gateway budget", (it) => {
  it.effect("REQ-090: each attempt's provider layer is handed the output cap the remainder buys", () => {
    const jobId = newJobId();
    const double = capturingProvider();
    return Effect.gen(function* () {
      const g = yield* gateway;
      const result = yield* g.run(decision(jobId, 50_000));
      // The default double answers a reading, which a decision run cannot decode: the cap is what matters here.
      assert.strictEqual(result.ending._tag, "MalformedOutput");
      // floor(50,000 x 1,000,000 / 15,000,000) = 3,333.
      assert.deepStrictEqual(capsOf(double.captured.limits), [{ outputCap: 3_333 }]);
      // The teacher's reference is unpriced: no cap.
      yield* g.run(decision(jobId, 50_000, "teacher"));
      assert.deepStrictEqual(capsOf(double.captured.limits), [{ outputCap: 3_333 }, {}]);
    }).pipe(Effect.provide(gatewayEnv({ scripted: double.slot })));
  });

  it.effect("REQ-091: an oversized prompt is refused as an over-budget call, with no provider request", () => {
    const jobId = newJobId();
    const double = capturingProvider();
    return freshRegistry(
      Effect.gen(function* () {
        const result = yield* Effect.flatMap(gateway, (g) => g.run(decision(jobId, 1)));
        assert.deepStrictEqual(result.ending, { _tag: "StoppedOnBudget" });
        assert.strictEqual(double.captured.language.length, 0);
        assert.deepStrictEqual(double.captured.modelIds, []);
        const stored = yield* eventsOfJob(jobId);
        assert.deepStrictEqual(
          stored.map((e) => e._tag),
          ["RunStarted", "ModelCallStarted", "ModelCallFailed", "RunEnded"],
        );
        const failed = stored[2];
        assert.isTrue(failed?._tag === "ModelCallFailed" && failed.failure === "over-budget");
        assert.isTrue(failed?._tag === "ModelCallFailed" && failed.callId === result.callId);
        const ended = stored[3];
        assert.deepStrictEqual(ended?._tag === "RunEnded" ? ended.ending : undefined, { _tag: "StoppedOnBudget" });
        assert.strictEqual(yield* counter("kernel_budget_stops_total"), 1);
        assert.strictEqual(yield* counter("kernel_calls_total", { result: "failed" }), 1);
        // No provider failed: nothing was sealed.
        assert.strictEqual(yield* counter("kernel_sealed_failures_total"), 0);
      }).pipe(Effect.provide(gatewayEnv({ scripted: double.slot }))),
    );
  });

  it.effect("REQ-091: a remainder that buys no output token is a stop like the refusal", () => {
    const jobId = newJobId();
    const double = capturingProvider();
    // The teacher priced at no input cost, so the prompt passes the estimate, and 15 micro-USD an output token.
    const teacherPriced: PriceList = {
      priceListVersionId,
      prices: [
        {
          ...stubModels.teacher,
          inputMicroUsdPerMillion: 0,
          outputMicroUsdPerMillion: 15_000_000,
          maxOutputTokens: 1_000_000,
        },
      ],
    };
    return Effect.gen(function* () {
      const result = yield* Effect.flatMap(gateway, (g) => g.run(decision(jobId, 14, "teacher")));
      assert.deepStrictEqual(result.ending, { _tag: "StoppedOnBudget" });
      assert.deepStrictEqual(double.captured.modelIds, []);
      const stored = yield* eventsOfJob(jobId);
      assert.deepStrictEqual(
        stored.map((e) => (e._tag === "ModelCallFailed" ? `${e._tag}:${e.failure}` : e._tag)),
        ["RunStarted", "ModelCallStarted", "ModelCallFailed:over-budget", "RunEnded"],
      );
    }).pipe(Effect.provide(gatewayEnv({ scripted: double.slot, prices: teacherPriced })));
  });

  it.effect("REQ-092, INV-8: a scripted run above its limit ends StoppedOnBudget with no proposal", () => {
    const fitting = newJobId();
    const over = newJobId();
    const bytes = imageBytes("req-092");
    const imageId = sha256(bytes);
    return Effect.gen(function* () {
      yield* storeImage(bytes);
      const g = yield* gateway;
      // The same scripted call under a limit it fits: its converted cost. The stub pack renders the limit into the
      // prompt, so both limits have three digits and both prompts the same size.
      const first = yield* g.run(extraction(fitting, imageId, 999));
      assert.strictEqual(first.ending._tag, "Proposed");
      const metered = (yield* eventsOfJob(fitting)).find((e) => e._tag === "ModelCallMetered");
      const cost = metered?._tag === "ModelCallMetered" ? metered.cost?.microUsd : undefined;
      if (cost === undefined) return assert.fail("the scripted call was not priced");
      assert.isTrue(cost - 1 >= 100 && cost - 1 <= 999, "the second limit has three digits too");
      // One micro-USD under it: the prompt still passes the estimate, the answer overspends.
      const result = yield* g.run(extraction(over, imageId, cost - 1));
      assert.deepStrictEqual(result.ending, { _tag: "StoppedOnBudget" });
      assert.notProperty(result.ending, "proposal");
      const stored = yield* eventsOfJob(over);
      assert.deepStrictEqual(
        stored.map((e) => e._tag),
        ["RunStarted", "ModelCallStarted", "ModelCallMetered", "RunEnded"],
      );
      const ended = stored[3];
      assert.deepStrictEqual(ended?._tag === "RunEnded" ? ended.ending : undefined, { _tag: "StoppedOnBudget" });
      // This case is the stop AFTER the call: the per-image estimate is zeroed, so the image alone (3,300 tokens at
      // 3 micro-USD, 9,900 micro-USD) does not refuse a three-digit limit before the call. See the next case.
    }).pipe(
      Effect.provide(
        gatewayEnv({
          scripted: scriptedLayer,
          rows: [rowFor(imageId)],
          values: { ...defaultSettingValues, imageEstimateTokens: 0 },
        }),
      ),
    );
  });

  it.effect("REQ-489, INV-8: the image's estimate alone refuses a run before the call", () => {
    const jobId = newJobId();
    const bytes = imageBytes("req-489");
    const imageId = sha256(bytes);
    return Effect.gen(function* () {
      yield* storeImage(bytes);
      // 3,300 tokens for the image at 3 micro-USD each is 9,900 micro-USD, over a limit of 4,000 whatever the text.
      const result = yield* Effect.flatMap(gateway, (g) => g.run(extraction(jobId, imageId, 4_000)));
      assert.deepStrictEqual(result.ending, { _tag: "StoppedOnBudget" });
      const stored = yield* eventsOfJob(jobId);
      assert.deepStrictEqual(
        stored.map((e) => e._tag),
        ["RunStarted", "ModelCallStarted", "ModelCallFailed", "RunEnded"],
      );
      const failed = stored[2];
      assert.strictEqual(failed?._tag === "ModelCallFailed" ? failed.failure : undefined, "over-budget");
      // Control: with the per-image estimate zeroed, the same run under the same limit is called and answers.
      const textOnly = newJobId();
      const control = yield* Effect.flatMap(gateway, (g) => g.run(extraction(textOnly, imageId, 4_000))).pipe(
        Effect.provide(
          gatewayEnv({
            scripted: scriptedLayer,
            rows: [rowFor(imageId)],
            values: { ...defaultSettingValues, imageEstimateTokens: 0 },
          }),
        ),
      );
      assert.strictEqual(control.ending._tag, "Proposed");
    }).pipe(Effect.provide(gatewayEnv({ scripted: scriptedLayer, rows: [rowFor(imageId)] })));
  });

  it.effect("REQ-092: a double's valid proposal over the limit is discarded", () => {
    const jobId = newJobId();
    const bytes = imageBytes("req-092-double");
    const imageId = sha256(bytes);
    const double = capturingProvider({ generateText: readingAnswer });
    return Effect.gen(function* () {
      yield* storeImage(bytes);
      // 1,234 and 567 tokens cost 12,207 micro-USD, over a limit of 10,000.
      const result = yield* Effect.flatMap(gateway, (g) => g.run(extraction(jobId, imageId, 10_000)));
      assert.deepStrictEqual(result.ending, { _tag: "StoppedOnBudget" });
      const stored = yield* eventsOfJob(jobId);
      // The double was called: this is the stop AFTER the call, not the refusal before it.
      assert.deepStrictEqual(
        stored.map((e) => e._tag),
        ["RunStarted", "ModelCallStarted", "ModelCallMetered", "RunEnded"],
      );
      const ended = stored.find((e) => e._tag === "RunEnded");
      assert.deepStrictEqual(ended?._tag === "RunEnded" ? ended.ending : undefined, { _tag: "StoppedOnBudget" });
      // The stop wins over a malformed answer too: a reading does not decode as a ruling.
      const malformed = yield* Effect.flatMap(gateway, (g) => g.run(decision(jobId, 10_000)));
      assert.deepStrictEqual(malformed.ending, { _tag: "StoppedOnBudget" });
      // The per-image estimate is zeroed, as in the case above: 3,300 image tokens at 3 micro-USD would refuse a
      // limit of 10,000 before the call.
    }).pipe(
      Effect.provide(
        gatewayEnv({ scripted: double.slot, values: { ...defaultSettingValues, imageEstimateTokens: 0 } }),
      ),
    );
  });

  it.effect("REQ-092b (AD-8): answering the whole cap overshoots by at most the call's input cost", () => {
    const jobId = newJobId();
    const limit = 50_000;
    const inputTokens = 1_000;
    const double = capturingProvider({
      generateText: answerWith((limits) => ({ input: inputTokens, output: limits.outputCap ?? 0 })),
    });
    return Effect.gen(function* () {
      const result = yield* Effect.flatMap(gateway, (g) => g.run(decision(jobId, limit)));
      assert.deepStrictEqual(result.ending, { _tag: "StoppedOnBudget" });
      assert.deepStrictEqual(capsOf(double.captured.limits), [{ outputCap: 3_333 }]);
      const metered = (yield* eventsOfJob(jobId)).find((e) => e._tag === "ModelCallMetered");
      const cost = metered?._tag === "ModelCallMetered" ? metered.cost?.microUsd : undefined;
      // ceil((1,000 x 3,000,000 + 3,333 x 15,000,000) / 1,000,000) = 3,000 + 49,995.
      assert.strictEqual(cost, 52_995);
      const inputCost = Math.ceil((inputTokens * studentPrice.inputMicroUsdPerMillion) / 1_000_000);
      assert.strictEqual((cost ?? 0) - limit, 2_995);
      assert.isAtMost((cost ?? 0) - limit, inputCost + 1);
    }).pipe(Effect.provide(gatewayEnv({ scripted: double.slot })));
  });

  it.effect("REQ-093: a provider that never answers fails the call as `timeout` at studentMs, with no retry", () => {
    const jobId = newJobId();
    const tracing = recordingTracing(true);
    const { studentMs } = defaultSettingValues.callTimeouts;
    return freshRegistry(
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const double = capturingProvider({ generateText: neverAnswers(entered) });
        yield* Effect.gen(function* () {
          const g = yield* gateway;
          const fiber = yield* Effect.forkChild(g.run(decision(jobId, 50_000)));
          yield* Deferred.await(entered);
          yield* awaitSleep(studentMs);
          yield* TestClock.adjust(studentMs - 1);
          for (let i = 0; i < 10; i++) yield* livePause;
          assert.isUndefined(fiber.pollUnsafe(), "the call is still waiting one millisecond before its timeout");
          yield* TestClock.adjust(1);
          const result = yield* Fiber.join(fiber);
          assert.deepStrictEqual(result.ending, { _tag: "CallFailed" });
          assert.strictEqual(double.captured.language.length, 1);
        }).pipe(Effect.provide(Layer.mergeAll(gatewayEnv({ scripted: double.slot }), tracing.layer)));
        const stored = yield* eventsOfJob(jobId);
        assert.deepStrictEqual(
          stored.map((e) => (e._tag === "ModelCallFailed" ? `${e._tag}:${e.failure}` : e._tag)),
          ["RunStarted", "ModelCallStarted", "ModelCallFailed:timeout", "RunEnded"],
        );
        const ended = stored[3];
        assert.deepStrictEqual(ended?._tag === "RunEnded" ? ended.ending : undefined, { _tag: "CallFailed" });
        // The sealed reason is on the counter and the span.
        assert.strictEqual(
          yield* counter("kernel_sealed_failures_total", { site: "gateway", reason: "TimeoutError" }),
          1,
        );
        const spans = tracing.exported().filter((span) => span.name === "gateway.call");
        assert.strictEqual(spans.length, 1);
        assert.strictEqual(spans[0]?.attributes[ATTR_FAILURE_REASON], "TimeoutError");
      }).pipe(Effect.provide(gatewayEnv({}))),
    );
  });

  it.effect(
    "REQ-093, INV-18: a scoring call times out at scoringMs and fails with the field-free ScoringFailed",
    () => {
      const jobId = newJobId();
      const { scoringMs } = defaultSettingValues.callTimeouts;
      const tracing = recordingTracing(true);
      return freshRegistry(
        Effect.gen(function* () {
          const entered = yield* Deferred.make<void>();
          const double = capturingProvider({ decide: decideNever(entered) });
          const error = yield* Effect.gen(function* () {
            const g = yield* gateway;
            const fiber = yield* Effect.forkChild(Effect.flip(g.score(scoreRequest(jobId))));
            yield* Deferred.await(entered);
            yield* awaitSleep(scoringMs);
            yield* TestClock.adjust(scoringMs - 1);
            for (let i = 0; i < 10; i++) yield* livePause;
            assert.isUndefined(fiber.pollUnsafe(), "the call is still waiting one millisecond before its timeout");
            yield* TestClock.adjust(1);
            return yield* Fiber.join(fiber);
          }).pipe(Effect.provide(Layer.mergeAll(gatewayEnv({ scripted: double.slot }), tracing.layer)));
          assert.instanceOf(error, ScoringFailed);
          assert.deepStrictEqual(Object.keys(error), ["_tag"]);
          assert.strictEqual(double.captured.decision.length, 1);
          const stored = yield* eventsOfJob(jobId);
          assert.deepStrictEqual(
            stored.map((e) => (e._tag === "ModelCallFailed" ? `${e._tag}:${e.failure}` : e._tag)),
            ["ModelCallStarted", "ModelCallFailed:timeout"],
          );
          // The sealed reason is on the counter and the span.
          assert.strictEqual(
            yield* counter("kernel_sealed_failures_total", { site: "gateway", reason: "TimeoutError" }),
            1,
          );
          const spans = tracing.exported().filter((span) => span.name === "gateway.call");
          assert.strictEqual(spans.length, 1);
          assert.strictEqual(spans[0]?.attributes[ATTR_FAILURE_REASON], "TimeoutError");
        }).pipe(Effect.provide(gatewayEnv({}))),
      );
    },
  );

  it.effect("REQ-094: three transient failures are three metered calls under one key, then CallFailed", () => {
    const jobId = newJobId();
    const bytes = imageBytes("req-094-fail");
    const imageId = sha256(bytes);
    const key = { executionId: uuid7(), stepName: "extract/student" };
    return Effect.gen(function* () {
      yield* storeImage(bytes);
      const g = yield* gateway;
      const fiber = yield* Effect.forkChild(g.run({ ...extraction(jobId, imageId, 50_000), key }));
      const backoffs = yield* driveBackoffs(fiber);
      const result = yield* Fiber.join(fiber);
      // INV-18: the failures are an ending, not an error.
      assert.deepStrictEqual(result.ending, { _tag: "CallFailed" });
      assert.deepStrictEqual(backoffs, [1_000, 2_000]);
      const stored = yield* eventsOfJob(jobId);
      assert.deepStrictEqual(
        stored.map((e) => (e._tag === "ModelCallFailed" ? `${e._tag}:${e.failure}` : e._tag)),
        [
          "RunStarted",
          "ModelCallStarted",
          "ModelCallFailed:transient",
          "ModelCallStarted",
          "ModelCallFailed:transient",
          "ModelCallStarted",
          "ModelCallFailed:transient",
          "RunEnded",
        ],
      );
      const callIds = stored.flatMap((e) => (e._tag === "ModelCallStarted" ? [e.callId] : []));
      assert.strictEqual(new Set(callIds).size, 3);
      assert.strictEqual(result.callId, callIds[2]);
    }).pipe(
      Effect.provide(
        gatewayEnv({
          scripted: scriptedLayer,
          rows: [rowFor(imageId, { StubReading: { _tag: "TransientError", failures: 3 } })],
        }),
      ),
    );
  });

  it.effect("REQ-094: two transient failures then an answer: three Started, two Failed, one Metered, Proposed", () => {
    const jobId = newJobId();
    const bytes = imageBytes("req-094-pass");
    const imageId = sha256(bytes);
    const key = { executionId: uuid7(), stepName: "extract/student" };
    return Effect.gen(function* () {
      yield* storeImage(bytes);
      const g = yield* gateway;
      const fiber = yield* Effect.forkChild(g.run({ ...extraction(jobId, imageId, 50_000), key }));
      const backoffs = yield* driveBackoffs(fiber);
      const result = yield* Fiber.join(fiber);
      assert.deepStrictEqual(result.ending, { _tag: "Proposed", proposal: { topic: "books", size: 3 } });
      assert.deepStrictEqual(backoffs, [1_000, 2_000]);
      const tags = yield* tagsOfJob(jobId);
      assert.deepStrictEqual(tags, [
        "RunStarted",
        "ModelCallStarted",
        "ModelCallFailed",
        "ModelCallStarted",
        "ModelCallFailed",
        "ModelCallStarted",
        "ModelCallMetered",
        "RunEnded",
      ]);
    }).pipe(
      Effect.provide(
        gatewayEnv({
          scripted: scriptedLayer,
          rows: [rowFor(imageId, { StubReading: { _tag: "TransientError", failures: 2 } })],
        }),
      ),
    );
  });

  it.effect("REQ-094, INV-18: a scoring call failing transiently past its retries fails with ScoringFailed", () => {
    const jobId = newJobId();
    const double = capturingProvider({ decide: () => Effect.fail(transientFailure()) });
    return Effect.gen(function* () {
      const g = yield* gateway;
      const fiber = yield* Effect.forkChild(Effect.flip(g.score(scoreRequest(jobId))));
      yield* driveBackoffs(fiber);
      const error = yield* Fiber.join(fiber);
      assert.instanceOf(error, ScoringFailed);
      assert.deepStrictEqual(Object.keys(error), ["_tag"]);
      assert.strictEqual(double.captured.decision.length, 3);
      assert.deepStrictEqual(yield* tagsOfJob(jobId), [
        "ModelCallStarted",
        "ModelCallFailed",
        "ModelCallStarted",
        "ModelCallFailed",
        "ModelCallStarted",
        "ModelCallFailed",
      ]);
    }).pipe(Effect.provide(gatewayEnv({ scripted: double.slot })));
  });

  it.effect("REQ-094: a double failing transiently once is retried with its cap again", () => {
    const jobId = newJobId();
    const double = capturingProvider({ generateText: failingTimes(1) });
    return Effect.gen(function* () {
      const g = yield* gateway;
      const fiber = yield* Effect.forkChild(g.run(decision(jobId, 50_000)));
      yield* driveBackoffs(fiber);
      yield* Fiber.join(fiber);
      assert.deepStrictEqual(capsOf(double.captured.limits), [{ outputCap: 3_333 }, { outputCap: 3_333 }]);
    }).pipe(Effect.provide(gatewayEnv({ scripted: double.slot })));
  });

  it.effect(
    "REQ-352: the budget-stop counter equals the record's StoppedOnBudget endings; a key repeat adds none",
    () => {
      const jobId = newJobId();
      const key = { executionId: uuid7(), stepName: "decide/student" };
      const double = capturingProvider();
      return freshRegistry(
        Effect.gen(function* () {
          const g = yield* gateway;
          const first = yield* g.run({ ...decision(jobId, 1), key });
          assert.deepStrictEqual(first.ending, { _tag: "StoppedOnBudget" });
          // A rerun of the same step: its RunEnded is a key repeat.
          const again = yield* g.run({ ...decision(jobId, 1), key });
          assert.deepStrictEqual(again.ending, { _tag: "StoppedOnBudget" });
          const stops = (yield* eventsOfJob(jobId)).filter(
            (e) => e._tag === "RunEnded" && e.ending._tag === "StoppedOnBudget",
          ).length;
          assert.strictEqual(stops, 1);
          assert.strictEqual(yield* counter("kernel_budget_stops_total"), stops);
        }).pipe(Effect.provide(gatewayEnv({ scripted: double.slot }))),
      );
    },
  );

  it.effect("a run whose input carries no budgetLimit fails with BudgetLimitMissing and records nothing", () => {
    const jobId = newJobId();
    const double = capturingProvider();
    return Effect.gen(function* () {
      const { budgetLimit: _dropped, ...input } = decision(jobId, 50_000).input;
      const error = yield* Effect.flip(
        Effect.flatMap(gateway, (g) => g.run({ ...decision(jobId, 50_000), input: input as never })),
      );
      assert.instanceOf(error, BudgetLimitMissing);
      assert.deepStrictEqual(Object.keys(error), ["_tag"]);
      assert.deepStrictEqual(yield* tagsOfJob(jobId), []);
      assert.deepStrictEqual(double.captured.modelIds, []);
    }).pipe(Effect.provide(gatewayEnv({ scripted: double.slot })));
  });
});
