/**
 * Questions are metered apart, limited, and closed to finance (story 71): the plan's I/O matrix rows REQ-319, REQ-320,
 * REQ-321, REQ-322 and REQ-323 against a fresh database with the stub pack. Questions are sent through the Inbox and
 * run on the in-memory engine; the energy export is read through the real Outbox as an operator.
 *
 * Every test runs on `TestClock`, so its real UTC day is 1970-01-01 unless it moves the clock; each test seeds its own
 * askers and reads only its own questions' rows. A second database holds questions and no job at all.
 */
import { assert, expect, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { events } from "@kernel/db/schema/record";
import type { Principal } from "@kernel/domain/api/session";
import { CallId, type JobId, QuestionId, RunId, type UserId } from "@kernel/domain/ids";
import type { EnergyExport } from "@kernel/domain/messages/out/exports/energy";
import { WorkingDay } from "@kernel/domain/vocabulary";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Inbox } from "@kernel/kernel/inbox/Inbox";
import { Outbox } from "@kernel/kernel/outbox/Outbox";
import { packLayer } from "@kernel/kernel/pack";
import { Record } from "@kernel/kernel/record/Record";
import { defaultSettingValues } from "@kernel/kernel/settings/SettingValues";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { stubModels, stubPack } from "@kernel/test-utils/stubPack";
import { and, count, eq, inArray, sql } from "drizzle-orm";
import { Effect, Exit, Layer } from "effect";
import { TestClock } from "effect/testing";
import { capturingProvider } from "../../gateway/doubles.js";
import { principalOf } from "../../inbox/support.js";
import { budgetFor, priceListVersionId, pricesFor } from "../support.js";
import { analystAnswers, answerOf, ask, eventsOfQuestion, ofType, questionEnv, seedJob } from "./support.js";

/** The working day `questionEnv`'s Calendar is fixed on. */
const DAY = 3;
const RANGE = { fromDay: DAY, toDay: DAY };

const jobsCounted = { _tag: "jobs", filters: {}, aggregate: { _tag: "Count" }, rowCap: 50 } as const;

/** A planner that plans `jobs` with a count, and an interpreter that cites nothing; each call reports 10 + 10 tokens. */
const analyst = () =>
  capturingProvider({
    generateText: analystAnswers({
      planning: answerOf(jobsCounted),
      interpreting: answerOf({ text: "You sent jobs.", citedRowIds: [] }),
    }),
  });

/** The analyst's model priced (3 and 15 USD per million tokens). */
const PRICED = pricesFor(stubModels.analyst.modelId);

/** The energy export as an operator. */
const energyOf = (params?: unknown) =>
  Effect.gen(function* () {
    const outbox = yield* Outbox;
    return (yield* outbox.export("energy", principalOf("operator"), params)) as EnergyExport;
  });

/** Every event of the database. */
const totalEvents = Effect.gen(function* () {
  const db = yield* Db;
  const [row] = yield* db.select({ n: count() }).from(events);
  return row?.n ?? 0;
});

/** The sum of the metered costs of a question's calls, read from the record. */
const meteredCostOf = (questionId: QuestionId) =>
  Effect.gen(function* () {
    const stored = yield* eventsOfQuestion(questionId);
    const callIds = ofType(stored, "ModelCallStarted").map((p) => p.callId as string);
    const db = yield* Db;
    const metered = yield* db
      .select({ payload: events.payload })
      .from(events)
      .where(and(eq(events.type, "ModelCallMetered"), inArray(events.callId, callIds)));
    return metered.reduce(
      (sum, row) => sum + ((row.payload as { cost?: { microUsd: number } }).cost?.microUsd ?? 0),
      0,
    );
  });

/** A job of `submitter` with one priced live call of `microUsd` and a teacher's decision, appended as the walk would. */
const seedDecidedJob = (submitter: UserId, microUsd: number) =>
  Effect.gen(function* () {
    const record = yield* Record;
    const jobId: JobId = yield* seedJob(submitter);
    const callId = CallId.make(Bun.randomUUIDv7());
    yield* record.append({
      jobId,
      event: {
        _tag: "ModelCallStarted",
        callId,
        subject: { _tag: "Job", jobId },
        step: "decide/teacher",
        purpose: "live",
        model: stubModels.teacher,
        scoring: false,
      } as never,
    });
    yield* record.append({
      jobId,
      event: {
        _tag: "ModelCallMetered",
        callId,
        purpose: "live",
        inputTokens: { value: 1, label: "reported", source: "provider" },
        outputTokens: { value: 1, label: "reported", source: "provider" },
        cost: { microUsd, label: "converted", priceListVersionId },
        providerReported: true,
      } as never,
    });
    yield* record.append({
      event: {
        _tag: "DecisionIssued",
        jobId,
        outcome: "yes",
        reason: "Rule r1 covers books.",
        provisional: true,
        by: { _tag: "Run", runId: RunId.make(Bun.randomUUIDv7()), level: "teacher" },
      } as never,
    });
    return jobId;
  });

/** Appends `n` `QuestionReceived` of `asker` at the test clock's time, as the Inbox would. */
const seedQuestions = (asker: Principal, n: number) =>
  Effect.gen(function* () {
    const record = yield* Record;
    for (let i = 0; i < n; i++) {
      yield* record.append({
        event: {
          _tag: "QuestionReceived",
          questionId: QuestionId.make(Bun.randomUUIDv7()),
          asker: asker.userId,
          role: asker.role,
          text: `Seeded question ${i + 1}`,
        } as never,
      });
    }
  });

/** Sends a `Question` through the Inbox, without waiting for its workflow. */
const send = (text: string, asker: Principal) =>
  Effect.gen(function* () {
    const inbox = yield* Inbox;
    return yield* inbox.accept({ _tag: "Question", text }, asker);
  });

/** The tag a failed exit failed with, or "succeeded". */
const tagOf = (exit: Exit.Exit<unknown, { readonly _tag: string }>) =>
  Exit.isSuccess(exit)
    ? "succeeded"
    : (exit.cause.reasons.find((r) => r._tag === "Fail") as { error?: { _tag: string } } | undefined)?.error?._tag;

layer(freshDatabaseLayer("question_metering_s71"), { timeout: 180_000 })("question metering (story 71)", (it) => {
  it.effect("REQ-319: a priced question beside a priced decided job leaves the job's energy unchanged", () => {
    const env = questionEnv({ slot: analyst().slot, prices: PRICED });
    return Effect.gen(function* () {
      const employee = principalOf("employee");
      yield* seedDecidedJob(employee.userId, 7_000);
      const before = yield* energyOf(RANGE);
      expect(before.perDecision.length).toBeGreaterThan(0);

      const { questionId, result } = yield* ask("How many jobs did I send?", employee);
      assert.strictEqual(result, "answered");
      const started = ofType(yield* eventsOfQuestion(questionId), "ModelCallStarted");
      assert.strictEqual(started.length, 2);
      for (const call of started) assert.strictEqual(call.purpose, "question");

      const after = yield* energyOf(RANGE);
      expect(after.perDecision).toEqual(before.perDecision);
      expect(after.withoutDecision).toEqual(before.withoutDecision);
      expect(after.decisionsWithoutEnergy).toEqual(before.decisionsWithoutEnergy);
      expect(after.unallocatedReplay).toEqual(before.unallocatedReplay);
      expect(before.perQuestion.filter((row) => row.questionId === questionId)).toEqual([]);
      const rows = after.perQuestion.filter((row) => row.questionId === questionId);
      expect(rows).toEqual([
        {
          questionId,
          workingDay: DAY,
          cost: { microUsd: yield* meteredCostOf(questionId), label: "converted", priceListVersionId },
        },
      ]);
      expect(after.perQuestion.length).toBe(before.perQuestion.length + 1);
    }).pipe(Effect.provide(env.layer));
  });

  it.effect("REQ-320: two priced questions of one day are two rows, each its own calls' labelled cost", () => {
    const env = questionEnv({ slot: analyst().slot, prices: PRICED });
    return Effect.gen(function* () {
      const employee = principalOf("employee");
      const first = yield* ask("How many jobs did I send?", employee);
      const second = yield* ask("How many jobs did I send this week?", principalOf("operator"));
      const exported = yield* energyOf(RANGE);
      const ids = [first.questionId, second.questionId];
      const rows = exported.perQuestion.filter((row) => ids.includes(row.questionId));
      expect(rows.map((row) => row.questionId)).toEqual(ids);
      for (const row of rows) {
        const metered = yield* meteredCostOf(row.questionId);
        expect(metered).toBeGreaterThan(0);
        expect(row.cost).toEqual({ microUsd: metered, label: "converted", priceListVersionId });
        expect(row.workingDay).toBe(DAY);
      }
    }).pipe(Effect.provide(env.layer));
  });

  it.effect(
    "REQ-320: a question whose calls fall after a day advance is one row, whole, in a read of its own day",
    () => {
      const env = questionEnv();
      return Effect.gen(function* () {
        const asker = principalOf("employee");
        const questionId = QuestionId.make(Bun.randomUUIDv7());
        const record = yield* Record;
        yield* record.append({
          event: {
            _tag: "QuestionReceived",
            questionId,
            asker: asker.userId,
            role: asker.role,
            text: "Mine?",
          } as never,
        });
        // Record over a Calendar on the next working day: the question's calls carry a later day than its receipt.
        // `Layer.fresh`: `Record.layer` is memoized by reference, and the env's Record is on the question's day.
        const nextDay = Layer.fresh(Record.layer).pipe(
          Layer.provide(Layer.mergeAll(Calendar.fixed(WorkingDay.make(DAY + 1)), packLayer(stubPack))),
        );
        const appendLate = (input: Parameters<typeof record.append>[0]) =>
          Effect.gen(function* () {
            const late = yield* Record;
            yield* late.append(input);
          }).pipe(Effect.provide(nextDay));
        const call = (microUsd: number, at: "started" | "metered") =>
          Effect.gen(function* () {
            const callId = CallId.make(Bun.randomUUIDv7());
            const started = {
              event: {
                _tag: "ModelCallStarted",
                callId,
                subject: { _tag: "Question", questionId },
                step: "plan",
                purpose: "question",
                model: stubModels.analyst,
                scoring: false,
              } as never,
            };
            const metered = {
              event: {
                _tag: "ModelCallMetered",
                callId,
                purpose: "question",
                inputTokens: { value: 1, label: "reported", source: "provider" },
                outputTokens: { value: 1, label: "reported", source: "provider" },
                cost: { microUsd, label: "converted", priceListVersionId },
                providerReported: true,
              } as never,
            };
            // "started": started on the question's day, metered the next; "metered": both on the next day.
            if (at === "started") yield* record.append(started);
            else yield* appendLate(started);
            yield* appendLate(metered);
          });
        yield* call(120, "started");
        yield* call(30, "metered");
        const exported = yield* energyOf(RANGE);
        expect(exported.perQuestion.filter((row) => row.questionId === questionId)).toEqual([
          { questionId, workingDay: DAY, cost: { microUsd: 150, label: "converted", priceListVersionId } },
        ]);
      }).pipe(Effect.provide(env.layer));
    },
  );

  it.effect("REQ-321: an analyst budget below one call's cost stops the planning run; the question is refused", () => {
    const env = questionEnv({ prices: PRICED, values: budgetFor("analyst", 1) });
    return Effect.gen(function* () {
      const { questionId, result } = yield* ask("How many jobs did I send?", principalOf("employee"));
      assert.strictEqual(result, "refused");
      const stored = yield* eventsOfQuestion(questionId);
      const ended = ofType(stored, "RunEnded", "plan");
      assert.strictEqual(ended.length, 1);
      assert.strictEqual((ended[0]?.ending as { _tag: string } | undefined)?._tag, "StoppedOnBudget");
      expect(ofType(stored, "QuestionRefused").map((p) => p.refusal)).toEqual(["QuestionPlanningFailed"]);
      expect(ofType(stored, "QuestionRefused", "plan")).toHaveLength(1);
    }).pipe(Effect.provide(env.layer));
  });

  it.effect("REQ-321: past the daily cap a question's call fails daily-cap with no provider request", () => {
    const double = analyst();
    const reference = { provider: "bedrock", modelId: "stubbed-real-analyst" } as const;
    const env = questionEnv({
      models: { ...stubModels, analyst: reference },
      providers: { bedrock: Effect.succeed(double.slot) },
      values: { ...defaultSettingValues, dailyCapMicroUsd: 0 },
    });
    return Effect.gen(function* () {
      const { questionId, result } = yield* ask("How many jobs did I send?", principalOf("employee"));
      assert.strictEqual(result, "refused");
      const stored = yield* eventsOfQuestion(questionId);
      const started = ofType(stored, "ModelCallStarted");
      assert.strictEqual(started.length, 1);
      assert.strictEqual(started[0]?.purpose, "question");
      const db = yield* Db;
      const failed = yield* db
        .select({ payload: events.payload })
        .from(events)
        .where(and(eq(events.type, "ModelCallFailed"), eq(events.callId, started[0]?.callId as string)));
      expect(failed.map((row) => row.payload)).toEqual([
        { _tag: "ModelCallFailed", callId: started[0]?.callId, purpose: "question", failure: "daily-cap" },
      ]);
      expect(double.captured.language).toEqual([]);
      expect(ofType(stored, "QuestionRefused", "plan").map((p) => p.refusal)).toEqual(["QuestionPlanningFailed"]);
    }).pipe(Effect.provide(env.layer));
  });

  it.effect("REQ-322: the 31st question of a real day is refused QuestionPastDailyLimit and appends nothing", () => {
    const env = questionEnv();
    return Effect.gen(function* () {
      const employee = principalOf("employee");
      yield* seedQuestions(employee, 30);
      const before = yield* totalEvents;
      const exit = yield* Effect.exit(send("One more?", employee));
      expect(tagOf(exit)).toBe("QuestionPastDailyLimit");
      if (Exit.isFailure(exit)) {
        const failure = exit.cause.reasons.find((r) => r._tag === "Fail") as { error: object } | undefined;
        expect(Object.keys(failure?.error ?? { x: 1 })).toEqual(["_tag"]);
      }
      for (let i = 0; i < 100; i++) yield* Effect.yieldNow;
      expect(yield* totalEvents).toBe(before);
    }).pipe(Effect.provide(env.layer));
  });

  it.effect("REQ-322: the limit is the setting's; another asker is still taken, and the next UTC day again", () => {
    const env = questionEnv({ slot: analyst().slot, values: { ...defaultSettingValues, questionsPerDay: 2 } });
    return Effect.gen(function* () {
      const employee = principalOf("employee");
      yield* ask("How many jobs did I send?", employee);
      yield* ask("How many jobs did I send today?", employee);
      const before = yield* totalEvents;
      expect(tagOf(yield* Effect.exit(send("A third?", employee)))).toBe("QuestionPastDailyLimit");
      expect(yield* totalEvents).toBe(before);

      const other = yield* ask("How many jobs did I send?", principalOf("employee"));
      assert.strictEqual(other.result, "answered");

      // 00:00 UTC of the next real day: the asker's count starts again.
      yield* TestClock.adjust("1 day");
      const next = yield* ask("How many jobs did I send?", employee);
      assert.strictEqual(next.result, "answered");
    }).pipe(Effect.provide(env.layer));
  });

  it.effect("REQ-322: two concurrent questions at the limit's last place: exactly one is taken", () => {
    const env = questionEnv({ slot: analyst().slot, values: { ...defaultSettingValues, questionsPerDay: 1 } });
    return Effect.gen(function* () {
      const employee = principalOf("employee");
      const exits = yield* Effect.all([Effect.exit(send("One?", employee)), Effect.exit(send("Two?", employee))], {
        concurrency: 2,
      });
      expect(exits.map(tagOf).sort()).toEqual(["QuestionPastDailyLimit", "succeeded"]);
      const db = yield* Db;
      const [row] = yield* db
        .select({ n: count() })
        .from(events)
        .where(and(eq(events.type, "QuestionReceived"), sql`${events.payload}->>'asker' = ${employee.userId}`));
      expect(row?.n).toBe(1);
    }).pipe(Effect.provide(env.layer));
  });

  it.effect("REQ-323: a finance user's Question is RoleRefused and the record holds no new event", () => {
    const env = questionEnv();
    return Effect.gen(function* () {
      const before = yield* totalEvents;
      const exit = yield* Effect.exit(send("How many receipts did I judge?", principalOf("finance")));
      expect(tagOf(exit)).toBe("RoleRefused");
      expect(yield* totalEvents).toBe(before);
    }).pipe(Effect.provide(env.layer));
  });
});

layer(freshDatabaseLayer("question_metering_nojob_s71"), { timeout: 180_000 })(
  "question metering without a job (story 71)",
  (it) => {
    it.effect("REQ-320: a database with questions and no job still returns its question rows, without params", () => {
      const env = questionEnv({ slot: analyst().slot, prices: PRICED });
      return Effect.gen(function* () {
        const first = yield* ask("How many jobs did I send?", principalOf("employee"));
        const second = yield* ask("How many jobs did I send?", principalOf("employee"));
        const db = yield* Db;
        const [jobs] = yield* db.select({ n: count() }).from(events).where(sql`${events.jobId} IS NOT NULL`);
        expect(jobs?.n).toBe(0);
        const exported = yield* energyOf();
        expect(exported.perDecision).toEqual([]);
        expect(exported.perQuestion.map((row) => row.questionId)).toEqual([first.questionId, second.questionId]);
        for (const row of exported.perQuestion) {
          expect(row.cost.microUsd).toBe(yield* meteredCostOf(row.questionId));
          expect(row.cost.label).toBe("converted");
        }
      }).pipe(Effect.provide(env.layer));
    });
  },
);
