/**
 * The drill as a question's catalogue line (story 56, REQ-327, INV-24), against a fresh database: a signed promotion,
 * priced decisions of two kinds, finance's verdicts, a demotion and a day close over working days 1 to 3, appended
 * through Record with a Calendar the test turns. Questions run on the in-memory engine with the Outbox behind a wrapper
 * that records its `export` calls.
 *
 * The tests run in order on one database: the drill's days first, then the questions.
 */
import { assert, expect, layer } from "@effect/vitest";
import type { Principal } from "@kernel/domain/api/session";
import { BundleVersionId, CallId, type JobId, PriceListVersionId, type QuestionId } from "@kernel/domain/ids";
import type { DrillExport, DrillRow } from "@kernel/domain/messages/out/exports/drill";
import { Kind, WorkingDay } from "@kernel/domain/vocabulary";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { runQuery } from "@kernel/kernel/outbox/catalogue";
import { Outbox } from "@kernel/kernel/outbox/Outbox";
import { packLayer } from "@kernel/kernel/pack";
import type { PackEvent } from "@kernel/kernel/record/projection";
import { Record } from "@kernel/kernel/record/Record";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { fixedQuery } from "@kernel/test-utils/scriptedProvider";
import { stubPack } from "@kernel/test-utils/stubPack";
import { DateTime, Effect, Layer } from "effect";
import { capturingProvider } from "../gateway/doubles.js";
import { principalOf } from "../inbox/support.js";
import { decisionOf, judge, kindedJob } from "../workflows/dayCloseSupport.js";
import { analystAnswers, answerOf, ask, questionEnv } from "../workflows/question/support.js";

const uuid7 = (): string => Bun.randomUUIDv7();
const A = Kind.make("books/a");
const B = Kind.make("books/b");
const PRICES = PriceListVersionId.make(uuid7());
const VERSION = BundleVersionId.make(uuid7());

const one = principalOf("operator");
const two = principalOf("operator");

/** The working day every seeding append is stamped with: the test turns it. */
const today = { day: 1 };
const calendar = Layer.succeed(
  Calendar,
  Calendar.of({
    workingDay: Effect.sync(() => WorkingDay.make(today.day)),
    now: DateTime.now,
    databaseMode: Effect.die("no database mode in this test"),
  }),
);
const seeding = Record.layer.pipe(Layer.provideMerge(Layer.mergeAll(calendar, packLayer(stubPack))));

/** The Outbox over the seeding services, for reads outside a question. */
const reading = Layer.fresh(Outbox.layer).pipe(Layer.provideMerge(seeding));

const append = (
  event: { readonly [key: string]: unknown },
  a: { readonly jobId?: JobId; readonly key?: { executionId: string; stepName: string } } = {},
) =>
  Effect.gen(function* () {
    return yield* (yield* Record).append({ event: event as PackEvent, ...a });
  });

/** A job of `kind` decided today as the stub's acceptance, by a student run whose one live call cost `microUsd`. */
const pricedDecision = (kind: Kind, microUsd: number) =>
  Effect.gen(function* () {
    const { jobId } = yield* kindedJob({ label: "drill-query", kind });
    const callId = CallId.make(uuid7());
    yield* append(
      {
        _tag: "ModelCallStarted",
        callId,
        subject: { _tag: "Job", jobId },
        step: "decide/student",
        purpose: "live",
        model: { provider: "scripted", modelId: "scripted-model" },
        scoring: false,
      },
      { jobId },
    );
    yield* append(
      {
        _tag: "ModelCallMetered",
        callId,
        purpose: "live",
        cost: { microUsd, label: "converted", priceListVersionId: PRICES },
        providerReported: true,
      },
      { jobId },
    );
    yield* append(decisionOf(jobId, { outcome: "no", level: "student" }) as unknown as { [key: string]: unknown });
    return jobId;
  });

/** The drill export as an operator reads it, with `params`. */
const drill = (params?: unknown) =>
  Effect.gen(function* () {
    const outbox = yield* Outbox;
    return (yield* outbox.export("drill", one, params)) as DrillExport;
  });

/** The answer export of a question, as its asker reads it. */
const answerFor = (questionId: QuestionId, asker: Principal) =>
  Effect.gen(function* () {
    const outbox = yield* Outbox;
    const exported = yield* outbox.export("answer", asker, { questionId });
    if (exported.result._tag !== "Answered") return assert.fail("the question was refused");
    return exported.result;
  });

/** Rows as the answer carries them: the export's row, tagged, with its working day as the row id. */
const rowsOf = (rows: ReadonlyArray<DrillRow>) =>
  rows.map((row) => ({ _tag: "drill" as const, rowId: String(row.workingDay), row }));

const newest = <A>(rows: ReadonlyArray<A>) => rows.slice(Math.max(0, rows.length - 50));

layer(freshDatabaseLayer("drill_query_s56"), { timeout: 180_000 })("The drill's catalogue line (story 56)", (it) => {
  it.effect("the drill's days: a signed version, priced decisions, verdicts, a demotion and a day close", () =>
    Effect.gen(function* () {
      today.day = 1;
      yield* append({
        _tag: "PromotionSigned",
        promotionId: uuid7(),
        bundleVersionId: VERSION,
        kinds: [A],
        reviewId: uuid7(),
        signer: uuid7(),
      });
      const a1 = yield* pricedDecision(A, 100);
      const a2 = yield* pricedDecision(A, 51);
      const b1 = yield* pricedDecision(B, 10);
      today.day = 2;
      yield* judge(a1, "no");
      yield* judge(a2, "yes");
      yield* judge(b1, "yes");
      today.day = 3;
      yield* append(
        { _tag: "KindDemoted", kind: A, bundleVersionId: VERSION, windowDays: 5, countedErrors: 3, judged: 60 },
        { key: { executionId: "day-close@1/2", stepName: `evaluate-alarm/${A}` } },
      );
      yield* append({ _tag: "DayClosed", workingDay: 2, attempt: 1 });
      const rows = (yield* drill()).rows;
      // Day 0 to day 3; day 2 holds the alarm and the demotion.
      expect(rows.map((row) => row.workingDay)).toEqual([0, 1, 2, 3]);
      expect(rows[2]).toMatchObject({ alarm: true, demoted: [A], closeAttempt: { value: 1, label: "counted" } });
    }).pipe(Effect.provide(reading)),
  );

  it.effect("REQ-327: an operator asks about the drill; the rows are the export's rows, tagged drill", () => {
    const env = questionEnv();
    return Effect.gen(function* () {
      const { questionId, result } = yield* ask("What happened in the drill?", one);
      assert.strictEqual(result, "answered");
      const answer = yield* answerFor(questionId, one);
      const rows = (yield* drill()).rows;
      assert.deepStrictEqual(answer.query, fixedQuery("drill"));
      assert.isAbove(rows.length, 2);
      // The newest 50 rows, in the export's order, each with its working day as its id; the count is over every row.
      assert.deepStrictEqual(answer.rows, rowsOf(newest(rows)));
      assert.deepStrictEqual(answer.figures, [{ name: "drill days", value: { value: rows.length, label: "counted" } }]);
      // INV-24: fetched under the asker's own principal.
      assert.include(
        env.calls.map((call) => call.name),
        "drill",
      );
      for (const call of env.calls) assert.deepStrictEqual(call.principal, one);
    }).pipe(Effect.provide(env.layer));
  });

  it.effect("REQ-327: the planned fromDay, toDay and kind pass through to the export as its params", () =>
    Effect.gen(function* () {
      const plans = [{ fromDay: 1, toDay: 2 }, { kind: B }, { fromDay: 2, kind: A }, { toDay: 1 }];
      for (const filters of plans) {
        const planning = answerOf({ _tag: "drill", filters, rowCap: 500 });
        const interpreting = answerOf({ text: "The days above.", citedRowIds: [] });
        const double = capturingProvider({ generateText: analystAnswers({ planning, interpreting }) });
        const env = questionEnv({ slot: double.slot });
        yield* Effect.gen(function* () {
          const { questionId, result } = yield* ask("How did the drill go?", two);
          assert.strictEqual(result, "answered", JSON.stringify(filters));
          const answer = yield* answerFor(questionId, two);
          const expected = (yield* drill(filters)).rows;
          assert.isAbove(expected.length, 0, JSON.stringify(filters));
          assert.deepStrictEqual(answer.rows, rowsOf(newest(expected)), JSON.stringify(filters));
        }).pipe(Effect.provide(env.layer));
      }
      // A cap below the count: the newest rows are kept, and the count is still over every row.
      {
        const planning = answerOf({ _tag: "drill", filters: {}, aggregate: { _tag: "Count" }, rowCap: 2 });
        const interpreting = answerOf({ text: "The days above.", citedRowIds: [] });
        const double = capturingProvider({ generateText: analystAnswers({ planning, interpreting }) });
        const env = questionEnv({ slot: double.slot });
        yield* Effect.gen(function* () {
          const { questionId, result } = yield* ask("How did the drill go?", two);
          assert.strictEqual(result, "answered");
          const answer = yield* answerFor(questionId, two);
          const rows = (yield* drill()).rows;
          assert.isAbove(rows.length, 2);
          assert.deepStrictEqual(answer.rows, rowsOf(rows.slice(-2)));
          assert.deepStrictEqual(answer.figures, [
            { name: "drill days", value: { value: rows.length, label: "counted" } },
          ]);
        }).pipe(Effect.provide(env.layer));
      }
      // The filters matter: the kind narrows the judged sample, the days narrow the rows.
      const all = (yield* drill().pipe(Effect.provide(reading))).rows;
      const onlyB = (yield* drill({ kind: B }).pipe(Effect.provide(reading))).rows;
      expect(all.find((row) => row.workingDay === 2)?.judged.value).toBe(3);
      expect(onlyB.find((row) => row.workingDay === 2)?.judged.value).toBe(1);
      expect(onlyB.find((row) => row.workingDay === 2)?.demoted).toEqual([]);
    }),
  );

  it.effect("REQ-327: an employee's and finance's drill query is QuestionOutsideCatalogue, nothing fetched", () => {
    const env = questionEnv();
    return Effect.gen(function* () {
      for (const role of ["employee", "finance"] as const) {
        const refused = yield* Effect.flip(runQuery(fixedQuery("drill"), principalOf(role)));
        assert.strictEqual(refused._tag, "QuestionOutsideCatalogue", role);
      }
      // Through the question workflow: the scripted planner plans the drill; the kernel refuses it.
      const { result } = yield* ask("What happened in the drill?", principalOf("employee"));
      assert.strictEqual(result, "refused");
      assert.deepStrictEqual(env.calls, []);
    }).pipe(Effect.provide(env.layer));
  });
});
