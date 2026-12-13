/**
 * The `answer` export (story 18, AD-21 rule 5): the answer to one question. Either the rows the kernel fetched, the
 * figures it computed with their labels, and maybe the analyst's text, marked as a model's interpretation; or the
 * refusal's tag. Each row names the export it came from.
 */
import { Schema } from "effect";
import { QuestionId } from "../../../ids.js";
import type { DomainPack } from "../../../pack.js";
import { AnswerFigure } from "../../../proposals.js";
import { PlannedQuery } from "../../../query.js";
import { CostRow } from "./cost.js";
import { DrillRow } from "./drill.js";
import { EnergyPerDecision } from "./energy.js";
import { EvalsRow } from "./evals.js";
import { FinanceQueueRow } from "./financeQueue.js";
import { jobsRowOf } from "./jobs.js";
import { MemoryPrecedent } from "./memory.js";
import { SettingChange } from "./settingsLog.js";
import { traceEntryOf } from "./trace.js";

const rowOf = <const Name extends string, Row extends Schema.Top>(name: Name, row: Row) =>
  Schema.TaggedStruct(name, { rowId: Schema.NonEmptyString, row });

/** One row of an answer, tagged with the export it came from. */
export const answerRowOf = <P extends DomainPack>(pack: P) =>
  Schema.Union([
    rowOf("jobs", jobsRowOf(pack)),
    rowOf("trace", traceEntryOf(pack)),
    rowOf("financeQueue", FinanceQueueRow),
    rowOf("energy", EnergyPerDecision),
    rowOf("cost", CostRow),
    rowOf("evals", EvalsRow),
    rowOf("settingsLog", SettingChange),
    rowOf("memory", MemoryPrecedent),
    rowOf("drill", DrillRow),
  ]);

/**
 * A figure the kernel computed (a count or a sum), with its label; a money Sum also names the price-list versions and
 * the bases it covers (story 101, REQ-595). Declared in `proposals.ts`, which the question events and the interpreting
 * input also use, without an import cycle.
 */
export { AnswerFigure } from "../../../proposals.js";

/** The analyst's text, marked as a model's interpretation, citing row ids. */
export const ModelInterpretation = Schema.TaggedStruct("ModelInterpretation", {
  text: Schema.NonEmptyString,
  citedRowIds: Schema.Array(Schema.NonEmptyString),
});
export type ModelInterpretation = typeof ModelInterpretation.Type;

/** The tags of the four question refusals (`errors.ts`). */
export const QuestionRefusal = Schema.Literals([
  "QuestionOutsideCatalogue",
  "QuestionPlanningFailed",
  "QuestionNoQueryFits",
  "QuestionPastDailyLimit",
]);
export type QuestionRefusal = typeof QuestionRefusal.Type;

export const answerExportOf = <P extends DomainPack>(pack: P) =>
  Schema.TaggedStruct("answer", {
    questionId: QuestionId,
    result: Schema.TaggedUnion({
      Answered: {
        query: PlannedQuery,
        rows: Schema.Array(answerRowOf(pack)),
        figures: Schema.Array(AnswerFigure),
        interpretation: Schema.optionalKey(ModelInterpretation),
      },
      Refused: { refusal: QuestionRefusal },
    }),
  });
