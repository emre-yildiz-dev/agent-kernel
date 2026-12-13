/**
 * The first question answered with a Sum (story 44, REQ-327, REQ-309, INV-9, INV-24): an operator asks "What was the
 * total energy?" through the Inbox; the scripted analyst plans the `energy` line with the Sum of `microUsd`; the
 * kernel fetches the energy export's `perDecision` rows under the operator's principal and adds their energy itself.
 *
 * Decided jobs with priced live calls are appended as the walk would. The file has its own database; each test still
 * compares the answer with the export read in the same test, never with constants alone.
 */
import { assert, expect, layer } from "@effect/vitest";
import { AnswerRecorded } from "@kernel/domain/events/question";
import { CallId, type JobId, type QuestionId, RunId, type UserId } from "@kernel/domain/ids";
import type { EnergyExport } from "@kernel/domain/messages/out/exports/energy";
import { type Level, WorkingDay } from "@kernel/domain/vocabulary";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Outbox } from "@kernel/kernel/outbox/Outbox";
import { packLayer } from "@kernel/kernel/pack";
import { Record } from "@kernel/kernel/record/Record";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { stubModels, stubPack } from "@kernel/test-utils/stubPack";
import { Effect, Layer, Schema } from "effect";
import { principalOf } from "../../inbox/support.js";
import { priceListVersionId, pricesFor } from "../support.js";
import { ask, eventsOfQuestion, ofType, questionEnv, seedJob } from "./support.js";

/** The working day `questionEnv`'s Calendar is fixed on. */
const DAY = 3;

/** The scripted plan: every recorded working day from the seed day 0. */
const SUM = { _tag: "energy", filters: { fromDay: 0 }, aggregate: { _tag: "Sum", field: "microUsd" }, rowCap: 50 };

/** The analyst's model priced, so a question's own calls have a cost in the range. */
const PRICED = pricesFor(stubModels.analyst.modelId);

/** A job of `submitter` with one priced live call of `microUsd` and a decision at `level`, appended as the walk would. */
const seedDecidedJob = (submitter: UserId, microUsd: number, level: Level) =>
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
        step: `decide/${level}`,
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
        by: { _tag: "Run", runId: RunId.make(Bun.randomUUIDv7()), level },
      } as never,
    });
    return jobId;
  });

const decodeAnswered = Schema.decodeUnknownSync(Schema.toCodecJson(AnswerRecorded));

/** One answer row as the event stores it: the export it came from, its id and the export's row. */
interface StoredRow {
  readonly _tag: string;
  readonly rowId: string;
  readonly row: unknown;
}

/** The question's one `AnswerRecorded`, decoded; its rows typed as stored (the pack's rows are JSON in the event). */
const answerOfQuestion = (questionId: QuestionId) =>
  Effect.gen(function* () {
    const answered = ofType(yield* eventsOfQuestion(questionId), "AnswerRecorded");
    assert.strictEqual(answered.length, 1);
    const answer = decodeAnswered(answered[0]);
    return { ...answer, rows: answer.rows as unknown as ReadonlyArray<StoredRow> };
  });

/** The energy export of every recorded working day, as an operator: the range the scripted plan reads. */
const energyOfAll = Effect.gen(function* () {
  const outbox = yield* Outbox;
  return (yield* outbox.export("energy", principalOf("operator"), { fromDay: 0 })) as EnergyExport;
});

/**
 * Runs `effect` over a Record whose Calendar is on `day`, so its appends carry that working day. `Layer.fresh`:
 * `Record.layer` is memoized by reference, and the env's Record is on `DAY`.
 */
const onDay = <A, E>(day: number, effect: Effect.Effect<A, E, Record>) =>
  effect.pipe(
    Effect.provide(
      Layer.fresh(Record.layer).pipe(
        Layer.provide(Layer.mergeAll(Calendar.fixed(WorkingDay.make(day)), packLayer(stubPack))),
      ),
    ),
  );

layer(freshDatabaseLayer("question_s44_energy_sum"), { timeout: 180_000 })("an energy Sum (story 44)", (it) => {
  it.effect("REQ-327: the total energy is the exact Sum of the energy rows, labelled as the least trusted", () => {
    const env = questionEnv({ prices: PRICED });
    return Effect.gen(function* () {
      const employee = principalOf("employee");
      yield* seedDecidedJob(employee.userId, 7_000, "teacher");
      yield* seedDecidedJob(employee.userId, 5_000, "student");
      yield* seedDecidedJob(employee.userId, 1_234, "student");
      // An earlier working day: the total covers every recorded day, not only the last.
      yield* onDay(DAY - 1, seedDecidedJob(employee.userId, 2_000, "teacher"));

      const { questionId, result } = yield* ask("What was the total energy?", principalOf("operator"));
      assert.strictEqual(result, "answered");
      const answer = yield* answerOfQuestion(questionId);
      expect(answer.query).toEqual(SUM);

      // The rows are the export's perDecision rows: day 2 teacher, day 3 teacher and student, all live.
      const exported = yield* energyOfAll;
      expect(answer.rows.every((row) => row._tag === "energy")).toBe(true);
      expect(answer.rows.map((row) => row.row)).toEqual(exported.perDecision);
      expect(answer.rows.length).toBe(3);
      expect(new Set(answer.rows.map((row) => row.rowId)).size).toBe(answer.rows.length);
      expect(answer.rows.map((row) => row.rowId).sort()).toEqual(
        ["2/-/teacher/live", "3/-/student/live", "3/-/teacher/live"].sort(),
      );

      const sum = exported.perDecision.reduce((total, row) => total + row.energy.microUsd, 0);
      expect(sum).toBe(15_234);
      // REQ-595 (story 101): the Sum of money names its price list and its basis, here all billed.
      expect(answer.figures).toEqual([
        {
          name: "microUsd",
          value: { value: sum, label: "converted" },
          priceListVersionIds: [priceListVersionId],
          bases: ["billed"],
        },
      ]);
    }).pipe(Effect.provide(env.layer));
  });

  it.effect("REQ-309: a question's metered cost in the range is no row of the answer and no part of the Sum", () => {
    const env = questionEnv({ prices: PRICED });
    return Effect.gen(function* () {
      const operator = principalOf("operator");
      // A priced question first: its calls are metered on the same day as the decisions.
      const first = yield* ask("How many jobs were sent?", operator);
      assert.strictEqual(first.result, "answered");
      const before = yield* energyOfAll;
      const own = before.perQuestion.filter((row) => row.questionId === first.questionId);
      expect(own.length).toBe(1);
      expect(own[0]?.cost.microUsd).toBeGreaterThan(0);

      const { questionId, result } = yield* ask("What was the total energy?", operator);
      assert.strictEqual(result, "answered");
      const answer = yield* answerOfQuestion(questionId);
      const after = yield* energyOfAll;
      // Both questions are metered in range, and neither reaches the answer.
      expect(after.perQuestion.map((row) => row.questionId)).toEqual(
        expect.arrayContaining([first.questionId, questionId]),
      );
      for (const row of answer.rows) {
        expect(row._tag).toBe("energy");
        expect((row.row as { readonly purpose: string }).purpose).not.toBe("question");
      }
      const rowIds = new Set(answer.rows.map((row) => row.rowId));
      for (const row of after.perQuestion) expect(rowIds.has(row.questionId)).toBe(false);
      const sum = after.perDecision.reduce((total, row) => total + row.energy.microUsd, 0);
      // REQ-595 (story 101): the Sum of money names its price list and its basis, here all billed.
      expect(answer.figures).toEqual([
        {
          name: "microUsd",
          value: { value: sum, label: "converted" },
          priceListVersionIds: [priceListVersionId],
          bases: ["billed"],
        },
      ]);
      // The decisions' energy did not move with the questions.
      expect(after.perDecision).toEqual(before.perDecision);
    }).pipe(Effect.provide(env.layer));
  });
});
