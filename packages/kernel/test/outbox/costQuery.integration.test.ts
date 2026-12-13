/**
 * The `cost` line of the question catalogue against fresh databases (story 45, REQ-327, REQ-309, INV-9, INV-24):
 *
 * - through `runQuery`: an operator's cost query answers the cost export's own rows, tagged `cost`, under the asker's
 *   principal; every filter (range, identity, provider, level, purpose); a Sum of `microUsd` adds only the rows that
 *   carry a cost and leaves a priced question call out; an employee is refused with nothing fetched;
 * - through `question@1` on the scripted analyst: "what did the calls cost" is answered with rows tagged `cost` that
 *   equal the cost export's rows, and none of them is the question's own call.
 *
 * Runs and calls are appended through Record with the stub pack, as the gateway would append them.
 */

import { expect, layer } from "@effect/vitest";
import type { Db } from "@kernel/db/Db";
import type { Principal } from "@kernel/domain/api/session";
import { CallId, JobId, PolicyVersionId, PriceListVersionId, QuestionId, RunId } from "@kernel/domain/ids";
import type { Money, TokenCount } from "@kernel/domain/numbers";
import type { PlannedQuery } from "@kernel/domain/query";
import { type Level, type ModelReference, WorkingDay } from "@kernel/domain/vocabulary";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { type AnswerRow, catalogueOf, runQuery } from "@kernel/kernel/outbox/catalogue";
import { SCORING_MODEL } from "@kernel/kernel/outbox/cost";
import { Outbox, type OutboxShape } from "@kernel/kernel/outbox/Outbox";
import { costRowId } from "@kernel/kernel/outbox/queries/cost";
import { packLayer } from "@kernel/kernel/pack";
import { Record } from "@kernel/kernel/record/Record";
import { bootstrapDatabase } from "@kernel/kernel/settings/bootstrap";
import { Settings } from "@kernel/kernel/settings/Settings";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { stubBundleVersion, stubModels, stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { Cause, Effect, Layer } from "effect";
import { principalOf } from "../inbox/support.js";
import { ask, questionEnv } from "../workflows/question/support.js";
import { uuid7 } from "../workflows/support.js";

const PRICES = PriceListVersionId.make("01937a00-0000-7000-8000-0000000045e1");
const STUDENT: ModelReference = { provider: "scripted", modelId: "stub-student-45" };
const BEDROCK: ModelReference = { provider: "bedrock", modelId: "stub-bedrock-45" };

const money = (microUsd: number): Money => ({ microUsd, label: "converted", priceListVersionId: PRICES });
const tokens = (value: number): TokenCount => ({ value, label: "estimated", source: "scripted" });

/** Record, fixed Settings and the Outbox, with the Calendar on `day`. */
const envOn = (day: number) => {
  const base = Layer.mergeAll(Calendar.fixed(WorkingDay.make(day)), packLayer(stubPack));
  const services = Layer.mergeAll(
    Record.layer,
    Settings.fixed({ bundle: stubBundleVersion, policy: stubPolicyVersion, models: stubModels }),
  ).pipe(Layer.provideMerge(base));
  return Outbox.layer.pipe(Layer.provideMerge(services));
};

const onDay = <A, E>(day: number, effect: Effect.Effect<A, E, Outbox | Record | Settings | Db>) =>
  effect.pipe(Effect.provide(envOn(day)));

/** One call: priced (cost and tokens, provider-reported) or without a provider report (never metered). */
type CallSeed = { readonly priced: number } | { readonly unreported: true };

interface RunSeed {
  readonly identity: "reader" | "chooser";
  readonly level: Level;
  readonly purpose: "live" | "shadow";
  readonly model: ModelReference;
  readonly calls: ReadonlyArray<CallSeed>;
}

const appendCall = (callId: CallId, subject: unknown, model: ModelReference, call: CallSeed, more: object) =>
  Effect.gen(function* () {
    const record = yield* Record;
    const purpose = (more as { readonly purpose: string }).purpose;
    yield* record.append({
      event: { _tag: "ModelCallStarted", callId, subject, step: "decide/student", model, ...more } as never,
    });
    if ("priced" in call) {
      yield* record.append({
        event: {
          _tag: "ModelCallMetered",
          callId,
          purpose,
          inputTokens: tokens(call.priced * 2),
          outputTokens: tokens(call.priced),
          cost: money(call.priced),
          providerReported: true,
        } as never,
      });
    }
  });

/** Appends one run of a job with its calls. */
const seedRun = (seed: RunSeed) =>
  Effect.gen(function* () {
    const record = yield* Record;
    const jobId = JobId.make(uuid7());
    const runId = RunId.make(uuid7());
    const subject = { _tag: "Job", jobId } as const;
    const input =
      seed.identity === "chooser"
        ? {
            jobId,
            topic: "books",
            size: 3,
            policyVersionId: PolicyVersionId.make(stubPolicyVersion.policyVersionId),
            precedentIds: [],
            budgetLimit: 50_000,
          }
        : { jobId, imageId: "a".repeat(64), budgetLimit: 50_000 };
    yield* record.append({
      event: {
        _tag: "RunStarted",
        runId,
        subject,
        step: seed.identity === "chooser" ? "decide/student" : "extract/student",
        level: seed.level,
        purpose: seed.purpose,
        identity: seed.identity,
        input,
      } as never,
    });
    for (const call of seed.calls) {
      yield* appendCall(CallId.make(uuid7()), subject, seed.model, call, {
        runId,
        purpose: seed.purpose,
        scoring: false,
      });
    }
  });

/** One scoring-model call of a job: no run, no level. */
const seedScoring = (priced: number) =>
  appendCall(
    CallId.make(uuid7()),
    { _tag: "Job", jobId: JobId.make(uuid7()) },
    stubModels.scoring,
    { priced },
    { purpose: "live", scoring: true },
  );

/** A question's priced run and call (purpose `question`), its subject the question. */
const seedQuestionCall = (priced: number) =>
  Effect.gen(function* () {
    const record = yield* Record;
    const questionId = QuestionId.make(uuid7());
    const runId = RunId.make(uuid7());
    const subject = { _tag: "Question", questionId } as const;
    yield* record.append({
      event: {
        _tag: "RunStarted",
        runId,
        subject,
        step: "plan",
        level: "teacher",
        purpose: "question",
        identity: "analyst",
        input: { _tag: "Planning", questionId, exports: ["jobs"], budgetLimit: 50_000 },
      } as never,
    });
    yield* appendCall(
      CallId.make(uuid7()),
      subject,
      stubModels.analyst,
      { priced },
      {
        runId,
        purpose: "question",
        scoring: false,
      },
    );
    return questionId;
  });

/** The Outbox's `export` calls made while `effect` runs, each with its principal. */
const counted = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const outbox = yield* Outbox;
    const calls: Array<{ readonly name: string; readonly principal: Principal; readonly params: unknown }> = [];
    const wrapped = Outbox.of({
      ...outbox,
      export: ((name, principal, params) => {
        calls.push({ name, principal, params });
        return outbox.export(name, principal, params);
      }) as OutboxShape["export"],
    });
    const exit = yield* Effect.exit(Effect.provideService(effect, Outbox, wrapped));
    return { exit, calls };
  });

const answered = (planned: PlannedQuery, asker: Principal) =>
  Effect.gen(function* () {
    const { exit, calls } = yield* counted(runQuery(planned, asker));
    if (exit._tag === "Failure") return expect.fail(`the query failed: ${String(exit.cause)}`);
    for (const call of calls) expect(call.principal).toEqual(asker);
    return { ...exit.value, calls };
  });

const costQueryOf = (
  filters: Extract<PlannedQuery, { _tag: "cost" }>["filters"],
  aggregate?: Extract<PlannedQuery, { _tag: "cost" }>["aggregate"],
): PlannedQuery => ({ _tag: "cost", filters, ...(aggregate === undefined ? {} : { aggregate }), rowCap: 500 });

/** The cost export's rows for `params`, as answer rows. */
const exportRows = (params: unknown) =>
  Effect.gen(function* () {
    const exported = yield* (yield* Outbox).export("cost", principalOf("operator"), params);
    return exported.rows.map((row): AnswerRow => ({ _tag: "cost", rowId: costRowId(row), row }));
  });

const DAY = 11;
const OTHER_DAY = 12;

/** A simulation database's bootstrap, as the settings log's own test makes it: settings, bundle, no user. */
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
).pipe(Effect.provide(packLayer(stubPack)));

layer(freshDatabaseLayer("cost_query_s45"), { timeout: 180_000 })("the cost line (story 45)", (it) => {
  it.effect("REQ-327, REQ-309, INV-9: the rows are the export's; filters; the Sum leaves a question call out", () =>
    Effect.gen(function* () {
      const operator = principalOf("operator");
      // The REQ-309 loop reads every operator line, the settings log's included, which needs a bootstrapped database.
      yield* bootstrap;
      // Day 11: a student reader with a priced and an unreported call, a teacher chooser on bedrock, a shadow
      // chooser, a reader whose only call has no report (a row with no cost), a scoring call, a priced question call.
      yield* onDay(
        DAY,
        Effect.gen(function* () {
          yield* seedRun({
            identity: "reader",
            level: "student",
            purpose: "live",
            model: STUDENT,
            calls: [{ priced: 100 }, { unreported: true }],
          });
          yield* seedRun({
            identity: "chooser",
            level: "teacher",
            purpose: "live",
            model: BEDROCK,
            calls: [{ priced: 400 }],
          });
          yield* seedRun({
            identity: "chooser",
            level: "student",
            purpose: "shadow",
            model: STUDENT,
            calls: [{ priced: 20 }],
          });
          yield* seedRun({
            identity: "reader",
            level: "teacher",
            purpose: "live",
            model: stubModels.teacher,
            calls: [{ unreported: true }],
          });
          yield* seedScoring(3);
          yield* seedQuestionCall(1_000_000);
        }),
      );
      yield* onDay(
        OTHER_DAY,
        seedRun({ identity: "chooser", level: "teacher", purpose: "live", model: BEDROCK, calls: [{ priced: 7 }] }),
      );

      yield* onDay(
        DAY,
        Effect.gen(function* () {
          const range = { fromDay: WorkingDay.make(DAY), toDay: WorkingDay.make(DAY) };
          const expected = yield* exportRows(range);
          expect(expected.map((row) => row.rowId)).toEqual([
            `reader|scripted|stub-student-45|student|live|${PRICES}`,
            `chooser|bedrock|stub-bedrock-45|teacher|live|${PRICES}`,
            `chooser|scripted|stub-student-45|student|shadow|${PRICES}`,
            "reader|scripted|stub-teacher|teacher|live|",
            `${SCORING_MODEL}|scripted|stub-scoring||live|${PRICES}`,
          ]);

          // REQ-327: the export's rows, tagged `cost`, fetched once under the operator with the range as params.
          const all = yield* answered(costQueryOf(range, { _tag: "Count" }), operator);
          expect(all.rows).toEqual(expected);
          expect(all.figures).toEqual([{ name: "cost rows", value: { value: 5, label: "counted" } }]);
          expect(all.calls.map((call) => [call.name, call.params])).toEqual([["cost", range]]);

          // REQ-309: no row has purpose question; the Sum is the priced rows only (100 + 400 + 20 + 3).
          for (const row of all.rows) expect((row.row as { readonly purpose: string }).purpose).not.toBe("question");
          const sum = yield* answered(costQueryOf(range, { _tag: "Sum", field: "microUsd" }), operator);
          // REQ-595 (story 101): a Sum of money names its price list and its basis, here all billed.
          expect(sum.figures).toEqual([
            {
              name: "microUsd",
              value: { value: 523, label: "converted" },
              priceListVersionIds: [PRICES],
              bases: ["billed"],
            },
          ]);
          // INV-9: the row without a cost gives no part, and its tokens none either. A token Sum names no basis.
          const input = yield* answered(costQueryOf(range, { _tag: "Sum", field: "inputTokens" }), operator);
          expect(input.figures).toStrictEqual([{ name: "inputTokens", value: { value: 1046, label: "estimated" } }]);

          // The filters.
          const ids = (rows: ReadonlyArray<AnswerRow>) => rows.map((row) => row.rowId);
          const at = (...indexes: ReadonlyArray<number>) => indexes.map((index) => expected[index]?.rowId ?? "");
          const cases: ReadonlyArray<
            readonly [string, Extract<PlannedQuery, { _tag: "cost" }>["filters"], ReadonlyArray<string>]
          > = [
            ["identity", { ...range, identity: "chooser" }, at(1, 2)],
            ["provider", { ...range, provider: "bedrock" }, at(1)],
            ["level student", { ...range, level: "student" }, at(0, 2)],
            // The scoring model's row has no level: it matches no level filter.
            ["level teacher", { ...range, level: "teacher" }, at(1, 3)],
            ["purpose shadow", { ...range, purpose: "shadow" }, at(2)],
            ["purpose live", { ...range, purpose: "live" }, at(0, 1, 3, 4)],
          ];
          for (const [name, filters, rowIds] of cases) {
            expect(ids((yield* answered(costQueryOf(filters), operator)).rows), name).toEqual(rowIds);
          }

          // The range: day 12 alone holds its one row; fromDay alone reaches it too; no range reads every day.
          const twelve = yield* answered(costQueryOf({ fromDay: WorkingDay.make(OTHER_DAY) }), operator);
          expect(twelve.rows).toEqual(yield* exportRows({ fromDay: WorkingDay.make(OTHER_DAY) }));
          expect(twelve.rows).toHaveLength(1);
          expect(twelve.calls.map((call) => call.params)).toEqual([{ fromDay: OTHER_DAY }]);
          const upTo = yield* answered(costQueryOf({ toDay: WorkingDay.make(DAY) }), operator);
          expect(ids(upTo.rows)).toEqual(ids(expected));
          const every = yield* answered(costQueryOf({}), operator);
          expect(every.rows).toEqual(yield* exportRows({}));
          // Day 12's call shares the bedrock row's key, so the open range holds it in that row: 400 + 7.
          const costOf = (rows: ReadonlyArray<AnswerRow>, rowId: string) =>
            (rows.find((row) => row.rowId === rowId)?.row as { readonly cost?: Money } | undefined)?.cost?.microUsd;
          expect(costOf(all.rows, at(1)[0] ?? "")).toBe(400);
          expect(costOf(every.rows, at(1)[0] ?? "")).toBe(407);
          expect(every.calls.map((call) => call.params)).toEqual([{}]);
          for (const row of every.rows) expect((row.row as { readonly purpose: string }).purpose).not.toBe("question");

          // REQ-309: no operator line, whatever it reads, answers a row with purpose question.
          for (const name of catalogueOf("operator")) {
            const lineRows = yield* answered({ _tag: name, filters: {}, rowCap: 500 } as PlannedQuery, operator);
            for (const row of lineRows.rows) {
              expect((row.row as { readonly purpose?: string }).purpose, name).not.toBe("question");
            }
          }
        }),
      );
    }),
  );

  it.effect("INV-24: an employee's cost query is refused, nothing fetched", () =>
    onDay(
      DAY,
      Effect.gen(function* () {
        const { exit, calls } = yield* counted(runQuery(costQueryOf({}, { _tag: "Count" }), principalOf("employee")));
        expect(exit._tag).toBe("Failure");
        if (exit._tag === "Failure") {
          const failure = exit.cause.reasons.find(Cause.isFailReason);
          expect((failure?.error as { readonly _tag: string } | undefined)?._tag).toBe("QuestionOutsideCatalogue");
        }
        expect(calls).toEqual([]);
      }),
    ),
  );
});

layer(freshDatabaseLayer("cost_question_s45"), { timeout: 180_000 })("a cost question (story 45)", (it) => {
  it.effect("REQ-327: 'what did the calls cost' is answered with rows tagged cost, equal to the export's rows", () => {
    const env = questionEnv();
    return Effect.gen(function* () {
      const operator = principalOf("operator");
      yield* seedRun({
        identity: "chooser",
        level: "teacher",
        purpose: "live",
        model: BEDROCK,
        calls: [{ priced: 400 }],
      });
      yield* seedRun({
        identity: "reader",
        level: "student",
        purpose: "live",
        model: STUDENT,
        calls: [{ unreported: true }],
      });
      yield* seedQuestionCall(1_000_000);

      const { questionId, result } = yield* ask("What did the calls cost?", operator);
      expect(result).toBe("answered");
      const outbox = yield* Outbox;
      const answer = yield* outbox.export("answer", operator, { questionId });
      if (answer.result._tag !== "Answered") return expect.fail("the question was refused");
      expect(answer.result.query).toEqual({ _tag: "cost", filters: {}, aggregate: { _tag: "Count" }, rowCap: 50 });
      const expected = yield* exportRows({});
      expect(expected).toHaveLength(2);
      expect(answer.result.rows.map((row) => row._tag)).toEqual(["cost", "cost"]);
      expect(answer.result.rows).toEqual(expected);
      expect(answer.result.figures).toEqual([{ name: "cost rows", value: { value: 2, label: "counted" } }]);
      // REQ-309: neither the seeded question call nor this question's own calls are a row.
      for (const row of answer.result.rows) {
        expect((row.row as { readonly purpose: string }).purpose).not.toBe("question");
        expect((row.row as { readonly identity: string }).identity).not.toBe("analyst");
      }
    }).pipe(Effect.provide(env.layer));
  });
});
