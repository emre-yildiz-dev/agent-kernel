/**
 * The two steps of `question@1` (story 69, REQ-312 to REQ-317, REQ-548; AD-5, AD-21, INV-24) and the reads they share.
 *
 * Question events and the runs of a question carry no job, so the steps read the record with `Db`: the question's
 * `QuestionReceived` by its `questionId`, and a step's own events by their logical key (execution id, step name,
 * type). Every read happens inside a step (AD-5 rule 2); every append is keyed by the step, so a rerun stores nothing
 * twice. A step returns a tag only (INV-5).
 *
 * - `plan`: its own `QuestionRefused` first, then its own `RunEnded`, then the analyst's planning run (purpose
 *   `question`, subject `Question`) on the question's text and the catalogue of the asker's role, with the analyst's
 *   run budget. It sees no row and no earlier question. A run that ends without a proposal, or a refusal of the
 *   gateway before any append (`InstructionsMissing`, a missing provider), appends `QuestionRefused
 *   {QuestionPlanningFailed}`. A planned `NoQuery` is `Planned`: only `runQuery` turns it into a refusal.
 * - `answer`: its own `AnswerRecorded` or `QuestionRefused` first. Then the plan's proposal, run through `runQuery`
 *   under the asker's own principal (INV-24): `QuestionOutsideCatalogue` and `QuestionNoQueryFits` append
 *   `QuestionRefused` with that tag. Otherwise each row is JSON-encoded as the answer row, the interpreting run gets
 *   the question, the rows and the kernel's figures, and its text is kept only when it cites no row outside them
 *   (`keepInterpretation`). A run that ends without a proposal, or a refusal before any append, leaves the answer
 *   without text. A rerun after the interpreting run started keeps the rows and figures that run recorded, never the
 *   ones fetched again. One `AnswerRecorded` closes the question.
 *
 * Nothing here imports `inbox/`, `memory/` or a settings writer: an answer changes no state (REQ-318).
 *
 * @module
 */
import { Db } from "@kernel/db/Db";
import { events } from "@kernel/db/schema/record";
import type { Principal } from "@kernel/domain/api/session";
import { type AnswerRecorded, QuestionReceived, QuestionRefused } from "@kernel/domain/events/question";
import type { QuestionId } from "@kernel/domain/ids";
import { answerRowOf } from "@kernel/domain/messages/out/exports/answer";
import { Interpretation, InterpretingInput } from "@kernel/domain/proposals";
import { PlannedQuery } from "@kernel/domain/query";
import type { StepName } from "@kernel/domain/vocabulary";
import { and, asc, eq, sql } from "drizzle-orm";
import { Effect, Exit, Schema } from "effect";
import { Gateway, type RunError } from "../../gateway/Gateway.js";
import { catalogueOf, runQuery } from "../../outbox/catalogue.js";
import { Pack } from "../../pack.js";
import { RecordUnavailable, unavailable } from "../../record/errors.js";
import type { PackEvent } from "../../record/projection.js";
import { Record } from "../../record/Record.js";
import { keepInterpretation } from "../../rules/citation.js";
import { budgetLimitOf, RunNotRecorded } from "../steps/context.js";

/** The step names of `question@1`, in order. Frozen with the workflow's name. */
export const planStep = "plan";
export const answerStep = "answer";
export const questionStepNames = [planStep, answerStep] as const;

/** What `plan` returns: a tag (INV-5). */
export const PlanResult = Schema.Literals(["Planned", "Refused"]);
export type PlanResult = typeof PlanResult.Type;

/** What `answer` returns: a tag (INV-5). */
export const AnswerResult = Schema.Literals(["Answered", "Refused"]);
export type AnswerResult = typeof AnswerResult.Type;

/** The question has no `QuestionReceived` in the record: the workflow was started for a question never accepted. */
export class QuestionNotReceived extends Schema.TaggedError<QuestionNotReceived>()("QuestionNotReceived", {}) {}

/** What every step of one question is a function of: ids only. */
export interface QuestionContext {
  readonly questionId: QuestionId;
  /** The workflow execution: with the step name, the logical key of every event a step appends (AD-5 rule 5). */
  readonly executionId: string;
}

const decodeReceived = Schema.decodeUnknownEffect(Schema.toCodecJson(QuestionReceived));
const decodeRefused = Schema.decodeUnknownEffect(Schema.toCodecJson(QuestionRefused));
const decodePlanned = Schema.decodeUnknownEffect(Schema.toCodecJson(PlannedQuery));
const decodeInterpretingInput = Schema.decodeUnknownEffect(Schema.toCodecJson(InterpretingInput));
const decodeInterpretation = Schema.decodeUnknownExit(Schema.toCodecJson(Interpretation));

/** The question's `QuestionReceived`, read by its id; `QuestionNotReceived` when the record holds none. */
export const questionReceived = (questionId: QuestionId) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const rows = yield* unavailable(
      db
        .select({ payload: events.payload })
        .from(events)
        .where(and(eq(events.type, "QuestionReceived"), sql`${events.payload}->>'questionId' = ${questionId}`))
        .orderBy(asc(events.position))
        .limit(1),
    );
    const row = rows[0];
    if (row === undefined) return yield* new QuestionNotReceived();
    return yield* Effect.mapError(decodeReceived(row.payload), () => new RecordUnavailable());
  });

/** The payload of the event of `type` that the step appended in this execution, if any. */
const ownPayload = (ctx: QuestionContext, stepName: StepName, type: string) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const rows = yield* unavailable(
      db
        .select({ payload: events.payload })
        .from(events)
        .where(and(eq(events.executionId, ctx.executionId), eq(events.stepName, stepName), eq(events.type, type)))
        .orderBy(asc(events.position))
        .limit(1),
    );
    return rows[0]?.payload as unknown;
  });

/** The ending of the run the step recorded in this execution, if it ended: `RunEnded.ending`, undecoded. */
const ownEnding = (ctx: QuestionContext, stepName: StepName) =>
  Effect.map(
    ownPayload(ctx, stepName, "RunEnded"),
    (payload) =>
      (payload as { readonly ending?: { readonly _tag?: unknown; readonly proposal?: unknown } } | undefined)?.ending,
  );

/** Appends `event` under the step's logical key. A repeat stores nothing. */
const appendKeyed = (ctx: QuestionContext, stepName: StepName, event: unknown) =>
  Effect.gen(function* () {
    const record = yield* Record;
    // A documented narrowing: Record validates the event against the pack's events before storing it.
    yield* record.append({ event: event as PackEvent, key: { executionId: ctx.executionId, stepName } });
  });

/** Appends the keyed `QuestionRefused` with `refusal` and answers `Refused`. */
const refuse = (ctx: QuestionContext, stepName: StepName, refusal: QuestionRefused["refusal"]) =>
  Effect.as(
    appendKeyed(ctx, stepName, {
      _tag: "QuestionRefused",
      questionId: ctx.questionId,
      refusal,
    } satisfies QuestionRefused),
    "Refused" as const,
  );

/**
 * A gateway refusal made before anything was appended (`RunError` other than Record's own tags) is a run with no
 * proposal: `undefined`. Record's own tags fail the step.
 */
const refusedBeforeAppend = (error: RunError) =>
  error._tag === "EventRefused" || error._tag === "RecordUnavailable" ? Effect.fail(error) : Effect.succeed(undefined);

/** The subject of every run and call of the question. */
const subjectOf = (ctx: QuestionContext) => ({ _tag: "Question" as const, questionId: ctx.questionId });

/** Step `plan`: the analyst's planning run, once. See the module's doc. */
export const plan = (ctx: QuestionContext) =>
  Effect.gen(function* () {
    if ((yield* ownPayload(ctx, planStep, "QuestionRefused")) !== undefined) return "Refused" as const;
    const recorded = yield* ownEnding(ctx, planStep);
    if (recorded !== undefined) {
      return recorded._tag === "Proposed"
        ? ("Planned" as const)
        : yield* refuse(ctx, planStep, "QuestionPlanningFailed");
    }

    const received = yield* questionReceived(ctx.questionId);
    const catalogue = catalogueOf(received.role);
    const [first, ...rest] = catalogue;
    // Never for an employee or an operator, the only askers: a role with nothing to plan on cannot be answered.
    if (first === undefined) return yield* refuse(ctx, planStep, "QuestionOutsideCatalogue");

    const gateway = yield* Gateway;
    const budgetLimit = yield* budgetLimitOf("analyst");
    const run = yield* gateway
      .run({
        identity: "planning",
        level: "teacher",
        purpose: "question",
        subject: subjectOf(ctx),
        step: planStep,
        key: { executionId: ctx.executionId, stepName: planStep },
        input: {
          _tag: "Planning",
          question: { questionId: ctx.questionId, text: received.text },
          catalogue: [first, ...rest],
          budgetLimit,
        },
      })
      .pipe(Effect.catch(refusedBeforeAppend));
    if (run?.ending._tag !== "Proposed") return yield* refuse(ctx, planStep, "QuestionPlanningFailed");
    return "Planned" as const;
  });

/** The planned query the plan's run proposed, read from its `RunEnded`. */
const plannedQuery = (ctx: QuestionContext) =>
  Effect.gen(function* () {
    const ending = yield* ownEnding(ctx, planStep);
    if (ending?._tag !== "Proposed") return yield* new RunNotRecorded();
    return yield* Effect.mapError(decodePlanned(ending.proposal), () => new RunNotRecorded());
  });

/** Step `answer`: the query through the Outbox, the interpreting run, the citation check, the answer. */
export const answer = (ctx: QuestionContext) =>
  Effect.gen(function* () {
    if ((yield* ownPayload(ctx, answerStep, "AnswerRecorded")) !== undefined) return "Answered" as const;
    const refused = yield* ownPayload(ctx, answerStep, "QuestionRefused");
    if (refused !== undefined) {
      yield* Effect.mapError(decodeRefused(refused), () => new RecordUnavailable());
      return "Refused" as const;
    }

    const received = yield* questionReceived(ctx.questionId);
    const planned = yield* plannedQuery(ctx);
    const asker: Principal = { userId: received.asker, role: received.role };
    const result = yield* runQuery(planned, asker).pipe(
      Effect.map((value) => ({ _tag: "Fetched" as const, value })),
      Effect.catchTags({
        QuestionOutsideCatalogue: (error) => Effect.succeed({ _tag: "Refused" as const, refusal: error._tag }),
        QuestionNoQueryFits: (error) => Effect.succeed({ _tag: "Refused" as const, refusal: error._tag }),
        QuestionPlanningFailed: (error) => Effect.succeed({ _tag: "Refused" as const, refusal: error._tag }),
      }),
    );
    if (result._tag === "Refused") return yield* refuse(ctx, answerStep, result.refusal);
    const { query, rows, figures } = result.value;

    const pack = yield* Pack;
    // A documented narrowing: a pack's Schemas need no services.
    const encodeRow = Schema.encodeUnknownEffect(
      Schema.toCodecJson(answerRowOf(pack)) as unknown as Schema.ConstraintCodec<unknown, Schema.Json>,
    );
    const encoded = yield* Effect.forEach(rows, (row) =>
      Effect.mapError(encodeRow(row), () => new RecordUnavailable()),
    );
    const fetchedIds = rows.map((row) => row.rowId);

    // A rerun after the interpreting run started (INV-5): the answer is built from what that run was handed, as its
    // `RunStarted` recorded it: its row ids, in that order, among the rows fetched again, and its figures. A recorded
    // row that is no longer fetched leaves the answer without text, and no model is called again.
    const started = yield* ownPayload(ctx, answerStep, "RunStarted");
    const handed =
      started === undefined
        ? undefined
        : yield* Effect.mapError(
            decodeInterpretingInput((started as { readonly input?: unknown }).input),
            () => new RecordUnavailable(),
          );
    const picked = (handed?.rowIds ?? fetchedIds).map((rowId) => fetchedIds.indexOf(rowId));
    const complete = picked.every((index) => index >= 0);
    const kept = picked.filter((index) => index >= 0);
    const keptRows = kept.map((index) => rows[index] as (typeof rows)[number]);
    const keptEncoded = kept.map((index) => encoded[index] as Schema.Json);
    const rowIds = keptRows.map((row) => row.rowId);
    const keptFigures = handed?.figures ?? figures;

    const recorded = yield* ownEnding(ctx, answerStep);
    const ending = !complete
      ? undefined
      : recorded !== undefined
        ? recorded
        : (yield* (yield* Gateway)
            .run({
              identity: "interpreting",
              level: "teacher",
              purpose: "question",
              subject: subjectOf(ctx),
              step: answerStep,
              key: { executionId: ctx.executionId, stepName: answerStep },
              input: {
                _tag: "Interpreting",
                question: { questionId: ctx.questionId, text: received.text },
                rows: keptEncoded.map((row, i) => ({
                  rowId: rowIds[i] ?? "",
                  values: (row as { readonly row: { readonly [key: string]: Schema.Json } }).row,
                })),
                figures: keptFigures,
                budgetLimit: yield* budgetLimitOf("analyst"),
              },
            })
            .pipe(Effect.catch(refusedBeforeAppend)))?.ending;
    // The proposal as the record holds it, decoded: one that does not decode is no text.
    const decoded = ending?._tag === "Proposed" ? decodeInterpretation(ending.proposal) : undefined;
    const proposal = decoded !== undefined && Exit.isSuccess(decoded) ? decoded.value : undefined;
    const interpretation = keepInterpretation(
      keptRows,
      proposal === undefined ? undefined : { _tag: "ModelInterpretation", ...proposal },
    );

    const event: AnswerRecorded = {
      _tag: "AnswerRecorded",
      questionId: ctx.questionId,
      query,
      rows: keptEncoded,
      rowIds,
      figures: keptFigures,
      ...(interpretation === undefined
        ? {}
        : { interpretation: { text: interpretation.text, citedRowIds: interpretation.citedRowIds } }),
    };
    yield* appendKeyed(ctx, answerStep, event);
    return "Answered" as const;
  });
