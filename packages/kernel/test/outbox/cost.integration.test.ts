/**
 * The `cost` export against a fresh database (story 42): one fresh database per verification row of the plan. Calls
 * are made through the gateway (Record, fixed Settings, a fixed price list, the stub pack, a capturing provider), then
 * the export is read through `Outbox.export("cost", operator)`. A query-counting Drizzle logger shows that one export
 * is one query.
 *
 * The Outbox hands `params` to the builder: one test reads a range and refuses undecodable params through
 * `Outbox.export("cost", operator, params)`. The other range rows call the builder `costExport` directly.
 */
import { assert, describe, it } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import type { Principal } from "@kernel/domain/api/session";
import { JobId, PriceListVersionId, UserId } from "@kernel/domain/ids";
import { CostExport } from "@kernel/domain/messages/out/exports/cost";
import { type Role, WorkingDay } from "@kernel/domain/vocabulary";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Gateway, gatewayOf } from "@kernel/kernel/gateway/Gateway";
import { type PriceList, PriceLists } from "@kernel/kernel/gateway/priceList";
import type { ProviderLayer } from "@kernel/kernel/gateway/providers";
import { costExport, SCORING_MODEL } from "@kernel/kernel/outbox/cost";
import { Outbox } from "@kernel/kernel/outbox/Outbox";
import { packLayer } from "@kernel/kernel/pack";
import { Record } from "@kernel/kernel/record/Record";
import { type BundleVersion, Settings } from "@kernel/kernel/settings/Settings";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { RightAnswers } from "@kernel/test-utils/scriptedProvider";
import { stubBundleVersion, stubModels, stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import { DateTime, Deferred, Effect, Fiber, Layer, Schema } from "effect";
import { Decision } from "effect/ai";
import { capturingProvider, decideNever, neverAnswers } from "../gateway/doubles.js";

type Stub = typeof stubPack;

const uuid7 = (): string => Bun.randomUUIDv7();
const newJobId = () => JobId.make(uuid7());
const jobSubject = (jobId: JobId) => ({ _tag: "Job" as const, jobId });
const principalOf = (role: Role): Principal => ({ userId: UserId.make(uuid7()), role });
const operator = principalOf("operator");
/** The stub pack's name for its decider identity. */
const decider = stubPack.schemas.decision.name;

const priceListVersionId = PriceListVersionId.make("01937a00-0000-7000-8000-0000000000e1");
const student = stubBundleVersion.bundle.model;
const teacher = stubModels.teacher;
/** Both levels priced: the student at 3 and 15 micro-USD a token, the teacher at 10 and 50. */
const prices: PriceList = {
  priceListVersionId,
  prices: [
    {
      ...student,
      inputMicroUsdPerMillion: 3_000_000,
      outputMicroUsdPerMillion: 15_000_000,
      maxOutputTokens: 1_000_000,
    },
    {
      ...teacher,
      inputMicroUsdPerMillion: 10_000_000,
      outputMicroUsdPerMillion: 50_000_000,
      maxOutputTokens: 1_000_000,
    },
  ],
};

const fullBundle: BundleVersion<Stub> = {
  ...stubBundleVersion,
  bundle: {
    ...stubBundleVersion.bundle,
    instructions: { ...stubBundleVersion.bundle.instructions, distiller: "Merge.", analyst: "Plan the query." },
  },
};

/** The gateway with Record, fixed Settings and prices, the stub pack, on working day `day`, over the test's `Db`. */
const gatewayEnv = (scripted: ProviderLayer<never>, day: number | Layer.Layer<Calendar> = 3) => {
  const calendar = typeof day === "number" ? Calendar.fixed(WorkingDay.make(day)) : day;
  const base = Layer.mergeAll(calendar, packLayer(stubPack));
  const services = Layer.mergeAll(
    Record.layer,
    Settings.fixed({ bundle: fullBundle, policy: stubPolicyVersion, models: stubModels }),
    PriceLists.fixed(prices),
    RightAnswers.inMemory([]),
  ).pipe(Layer.provideMerge(base));
  return Gateway.layer({ mode: "simulation", scripted }).pipe(Layer.provideMerge(services));
};

const gateway = gatewayOf<Stub>();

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

/** A `Db` over the test's `PgClient` whose Drizzle logger counts every query it runs. */
const countingDb = (counter: { n: number }) =>
  Layer.effect(
    Db,
    PgDrizzle.make().pipe(
      Effect.provide(
        // In `Layer.merge` the right-hand layer wins: the counting logger replaces the no-op one.
        Layer.merge(
          PgDrizzle.DefaultServices,
          PgDrizzle.EffectLogger.layerFromDrizzle({
            logQuery: () => {
              counter.n += 1;
            },
          }),
        ),
      ),
    ),
  );

/** The Outbox over a counting `Db`, with Record and the stub pack. */
const outboxCounting = (counter: { n: number }) =>
  Outbox.layer.pipe(
    Layer.provide(countingDb(counter)),
    Layer.provide(
      Record.layer.pipe(Layer.provideMerge(Layer.mergeAll(Calendar.fixed(WorkingDay.make(3)), packLayer(stubPack)))),
    ),
  );

/** Reads the cost export through the Outbox, counting its queries; checks it encodes (INV-9). */
const readCost = (principal: Principal = operator) =>
  Effect.gen(function* () {
    const counter = { n: 0 };
    const value = yield* Effect.gen(function* () {
      return yield* (yield* Outbox).export("cost", principal);
    }).pipe(Effect.provide(outboxCounting(counter)));
    assert.doesNotThrow(() => Schema.encodeUnknownSync(CostExport)(value));
    return { value, queries: counter.n };
  });

/** Reads the cost export with `params` through the Outbox, counting its queries; checks it encodes (INV-9). */
const readCostVia = (params: unknown) =>
  Effect.gen(function* () {
    const counter = { n: 0 };
    const value = yield* Effect.gen(function* () {
      return yield* (yield* Outbox).export("cost", operator, params);
    }).pipe(Effect.provide(outboxCounting(counter)));
    assert.doesNotThrow(() => Schema.encodeUnknownSync(CostExport)(value));
    return { value, queries: counter.n };
  });

/** Calls the builder with `params` over a counting `Db`. */
const readCostWith = (params: unknown) =>
  Effect.gen(function* () {
    const counter = { n: 0 };
    const value = yield* costExport(operator, params).pipe(
      Effect.provide(Layer.mergeAll(countingDb(counter), packLayer(stubPack))),
    );
    assert.doesNotThrow(() => Schema.encodeUnknownSync(CostExport)(value));
    return { value, queries: counter.n };
  });

const tagOf = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) => error._tag);

const fresh = (label: string) => Effect.provide(freshDatabaseLayer(label));

/** A Calendar on day 3 for its first read of the working day, and on day 4 after it. */
const turningCalendar = () => {
  let reads = 0;
  return Layer.succeed(
    Calendar,
    Calendar.of({
      workingDay: Effect.sync(() => WorkingDay.make(reads++ === 0 ? 3 : 4)),
      now: DateTime.now,
      databaseMode: Effect.die("no database mode in this test"),
    }),
  );
};

// Each test creates and migrates its own database inside its body.
describe("The cost export (story 42)", { timeout: 120_000 }, () => {
  it.effect(
    "REQ-176, INV-9: runs on two priced models: one row each with calls, runs, tokens and money naming the list",
    () => {
      const double = capturingProvider();
      return Effect.gen(function* () {
        yield* Effect.gen(function* () {
          const g = yield* gateway;
          yield* g.run(decision(newJobId(), 1_000_000));
          yield* g.run(decision(newJobId(), 1_000_000));
          yield* g.run(decision(newJobId(), 1_000_000, "teacher"));
        }).pipe(Effect.provide(gatewayEnv(double.slot)));
        const { value, queries } = yield* readCost();
        assert.strictEqual(queries, 1);
        // The double reports 1,234 input and 567 output tokens a call.
        const tokens = (calls: number) =>
          ({
            inputTokens: { value: 1234 * calls, label: "reported", source: "provider" },
            outputTokens: { value: 567 * calls, label: "reported", source: "provider" },
          }) as const;
        const microUsd = (input: number, output: number) => Math.ceil((1234 * input + 567 * output) / 1_000_000);
        assert.deepStrictEqual(value.rows, [
          {
            identity: decider,
            model: student,
            level: "student",
            purpose: "live",
            calls: { value: 2, label: "counted" },
            runs: { value: 2, label: "counted" },
            budgetStops: { value: 0, label: "counted" },
            unreported: { value: 0, label: "counted" },
            ...tokens(2),
            cost: {
              microUsd: 2 * microUsd(3_000_000, 15_000_000),
              label: "converted",
              priceListVersionId,
            },
          },
          {
            identity: decider,
            model: teacher,
            level: "teacher",
            purpose: "live",
            calls: { value: 1, label: "counted" },
            runs: { value: 1, label: "counted" },
            budgetStops: { value: 0, label: "counted" },
            unreported: { value: 0, label: "counted" },
            ...tokens(1),
            cost: { microUsd: microUsd(10_000_000, 50_000_000), label: "converted", priceListVersionId },
          },
        ]);
        assert.deepStrictEqual(value.budgetStops, []);
        assert.deepStrictEqual(value.unreportedCalls, []);
      }).pipe(fresh("cost_two_models"));
    },
  );

  it.effect("REQ-177: a budget stop and a call with no end event are listed and counted on their rows", () => {
    const stopped = newJobId();
    const hangingJob = newJobId();
    return Effect.gen(function* () {
      // A run whose prompt alone is over its limit: refused as over-budget, the run stopped on its budget.
      yield* Effect.flatMap(gateway, (g) => g.run(decision(stopped, 1, "teacher"))).pipe(
        Effect.provide(gatewayEnv(capturingProvider().slot)),
      );
      const entered = yield* Deferred.make<void>();
      const hanging = capturingProvider({ generateText: neverAnswers(entered) });
      yield* Effect.gen(function* () {
        const g = yield* gateway;
        const fiber = yield* Effect.forkChild(g.run(decision(hangingJob, 1_000_000)));
        yield* Deferred.await(entered);
        yield* Fiber.interrupt(fiber);
      }).pipe(Effect.provide(gatewayEnv(hanging.slot)));

      const { value, queries } = yield* readCost();
      assert.strictEqual(queries, 1);
      const teacherRow = value.rows.find((row) => row.level === "teacher");
      const studentRow = value.rows.find((row) => row.level === "student");
      assert.deepStrictEqual(teacherRow?.budgetStops, { value: 1, label: "counted" });
      assert.deepStrictEqual(teacherRow?.unreported, { value: 0, label: "counted" });
      assert.deepStrictEqual(teacherRow?.calls, { value: 1, label: "counted" });
      assert.notProperty(teacherRow, "cost");
      assert.deepStrictEqual(studentRow?.unreported, { value: 1, label: "counted" });
      assert.deepStrictEqual(studentRow?.calls, { value: 1, label: "counted" });
      assert.deepStrictEqual(studentRow?.runs, { value: 1, label: "counted" });

      const [stop] = value.budgetStops ?? [];
      assert.strictEqual(value.budgetStops?.length, 1);
      assert.strictEqual(stop?.identity, decider);
      assert.strictEqual(stop?.level, "teacher");
      assert.strictEqual(stop?.purpose, "live");
      assert.deepStrictEqual(stop?.model, teacher);
      assert.strictEqual(stop?.workingDay, 3);
      assert.strictEqual(stop?.jobId, stopped);

      const [unreported] = value.unreportedCalls ?? [];
      assert.strictEqual(value.unreportedCalls?.length, 1);
      assert.strictEqual(unreported?.answered, false);
      assert.strictEqual(unreported?.jobId, hangingJob);
      assert.deepStrictEqual(unreported?.model, student);
    }).pipe(fresh("cost_budget_stop"));
  });

  it.effect("REQ-286: a scoring call interrupted after its start is listed among the calls without a report", () => {
    const jobId = newJobId();
    return Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const hanging = capturingProvider({ decide: decideNever(entered) });
      yield* Effect.gen(function* () {
        const g = yield* gateway;
        const fiber = yield* Effect.forkChild(g.score(scoreRequest(jobId)));
        yield* Deferred.await(entered);
        yield* Fiber.interrupt(fiber);
      }).pipe(Effect.provide(gatewayEnv(hanging.slot)));

      const { value } = yield* readCost();
      assert.strictEqual(value.rows.length, 1);
      const [row] = value.rows;
      assert.strictEqual(row?.identity, SCORING_MODEL);
      assert.notProperty(row, "level");
      assert.deepStrictEqual(row?.runs, { value: 0, label: "counted" });
      assert.deepStrictEqual(row?.unreported, { value: 1, label: "counted" });
      assert.deepStrictEqual(
        (value.unreportedCalls ?? []).map((call) => [call.identity, call.answered, call.jobId]),
        [[SCORING_MODEL, false, jobId]],
      );
    }).pipe(fresh("cost_interrupted"));
  });

  it.effect("AD-17: finance and employee are refused; nothing is read", () =>
    Effect.gen(function* () {
      for (const role of ["finance", "employee"] as const) {
        const counter = { n: 0 };
        const tag = yield* tagOf(
          Effect.gen(function* () {
            return yield* (yield* Outbox).export("cost", principalOf(role));
          }).pipe(Effect.provide(outboxCounting(counter))),
        );
        assert.strictEqual(tag, "RoleRefused");
        assert.strictEqual(counter.n, 0);
      }
    }).pipe(fresh("cost_roles")),
  );

  it.effect("REQ-176: a day range over days 3 and 4 holds day 4 only, read in one query", () => {
    const double = capturingProvider();
    return Effect.gen(function* () {
      const onDay = (day: number, budgetLimit: number) =>
        Effect.flatMap(gateway, (g) => g.run(decision(newJobId(), budgetLimit))).pipe(
          Effect.provide(gatewayEnv(double.slot, day)),
        );
      yield* onDay(3, 1_000_000);
      yield* onDay(3, 1);
      yield* onDay(4, 1_000_000);

      const day4 = yield* readCostWith({ fromDay: 4, toDay: 4 });
      assert.strictEqual(day4.queries, 1);
      assert.strictEqual(day4.value.rows.length, 1);
      assert.deepStrictEqual(day4.value.rows[0]?.calls, { value: 1, label: "counted" });
      assert.deepStrictEqual(day4.value.rows[0]?.runs, { value: 1, label: "counted" });
      assert.deepStrictEqual(day4.value.budgetStops, []);

      const day3 = yield* readCostWith({ toDay: 3 });
      assert.strictEqual(day3.queries, 1);
      assert.deepStrictEqual(day3.value.rows[0]?.calls, { value: 2, label: "counted" });
      assert.strictEqual(day3.value.budgetStops?.length, 1);

      // No params, through the builder and through the Outbox: the whole record, one query.
      const all = yield* readCostWith(undefined);
      assert.strictEqual(all.queries, 1);
      assert.deepStrictEqual(all.value.rows[0]?.calls, { value: 3, label: "counted" });
      const viaOutbox = yield* readCost();
      assert.strictEqual(viaOutbox.queries, 1);
      assert.deepStrictEqual(viaOutbox.value, all.value);

      // fromDay above toDay: empty, no query.
      const inverted = yield* readCostWith({ fromDay: 4, toDay: 3 });
      assert.strictEqual(inverted.queries, 0);
      assert.deepStrictEqual(inverted.value, { _tag: "cost", rows: [], budgetStops: [], unreportedCalls: [] });
    }).pipe(fresh("cost_range"));
  });

  it.effect("REQ-176: through the Outbox, a range holds day 4 only in one query; bad params are NotVisible", () => {
    const double = capturingProvider();
    return Effect.gen(function* () {
      const onDay = (day: number) =>
        Effect.flatMap(gateway, (g) => g.run(decision(newJobId(), 1_000_000))).pipe(
          Effect.provide(gatewayEnv(double.slot, day)),
        );
      yield* onDay(3);
      yield* onDay(3);
      yield* onDay(4);

      const day4 = yield* readCostVia({ fromDay: 4, toDay: 4 });
      assert.strictEqual(day4.queries, 1);
      assert.strictEqual(day4.value.rows.length, 1);
      assert.deepStrictEqual(day4.value.rows[0]?.calls, { value: 1, label: "counted" });
      assert.deepStrictEqual(day4.value.rows[0]?.runs, { value: 1, label: "counted" });
      // Control: without params the same Outbox read holds all three calls.
      const all = yield* readCostVia(undefined);
      assert.deepStrictEqual(all.value.rows[0]?.calls, { value: 3, label: "counted" });

      const counter = { n: 0 };
      const tag = yield* tagOf(
        Effect.gen(function* () {
          return yield* (yield* Outbox).export("cost", operator, { fromDay: "four" });
        }).pipe(Effect.provide(outboxCounting(counter))),
      );
      assert.strictEqual(tag, "NotVisible");
      assert.strictEqual(counter.n, 0);
    }).pipe(fresh("cost_outbox_range"));
  });

  it.effect("REQ-176: a call in range whose run started the day before is read with its run's identity", () => {
    const jobId = newJobId();
    return Effect.gen(function* () {
      const stored = yield* Effect.gen(function* () {
        const g = yield* gateway;
        yield* g.run(decision(jobId, 1_000_000));
        return yield* (yield* Record).eventsOfJob(jobId);
      }).pipe(Effect.provide(gatewayEnv(capturingProvider().slot, turningCalendar())));
      // The precondition: the run started on day 3, its call on day 4.
      assert.deepStrictEqual(
        stored.map((s) => [s.type, s.workingDay]),
        [
          ["RunStarted", 3],
          ["ModelCallStarted", 4],
          ["ModelCallMetered", 4],
          ["RunEnded", 4],
        ],
      );
      const day4 = yield* readCostWith({ fromDay: 4 });
      assert.strictEqual(day4.queries, 1);
      assert.strictEqual(day4.value.rows.length, 1);
      assert.strictEqual(day4.value.rows[0]?.identity, decider);
      assert.strictEqual(day4.value.rows[0]?.level, "student");
      assert.deepStrictEqual(day4.value.rows[0]?.calls, { value: 1, label: "counted" });
      // The run started before the range: it is not counted.
      assert.deepStrictEqual(day4.value.rows[0]?.runs, { value: 0, label: "counted" });
      const day3 = yield* readCostWith({ toDay: 3 });
      assert.deepStrictEqual(day3.value.rows, []);
    }).pipe(fresh("cost_run_before"));
  });

  it.effect("REQ-176: params that do not decode are NotVisible, with no query", () =>
    Effect.gen(function* () {
      for (const params of [{ fromDay: "three" }, { toDay: -1 }, "day 4", { fromDay: 1.5 }]) {
        const counter = { n: 0 };
        const tag = yield* tagOf(
          costExport(operator, params).pipe(Effect.provide(Layer.mergeAll(countingDb(counter), packLayer(stubPack)))),
        );
        assert.strictEqual(tag, "NotVisible");
        assert.strictEqual(counter.n, 0);
      }
    }).pipe(fresh("cost_params")),
  );
});
