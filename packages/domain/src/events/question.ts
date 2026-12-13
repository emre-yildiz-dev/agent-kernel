/**
 * Question events (story 4; written by stories 69 and 71, AD-21). The asker is the principal that sent the question.
 *
 * `AnswerRecorded` (story 69, REQ-316) holds what the answer export sends: the query, the rows as the kernel fetched
 * them (each the JSON encoding of the pack's answer row, `answerRowOf`), their ids, the kernel's figures and, when the
 * interpreting run proposed text that cites only those rows, that text with its cited row ids.
 */
import { Schema } from "effect";
import { QuestionId, UserId } from "../ids.js";
import { AnswerFigure } from "../proposals.js";
import { PlannedQuery } from "../query.js";

export const QuestionReceived = Schema.TaggedStruct("QuestionReceived", {
  questionId: QuestionId,
  asker: UserId,
  role: Schema.Literals(["employee", "operator"]),
  text: Schema.NonEmptyString,
});
export type QuestionReceived = typeof QuestionReceived.Type;

/** The refusal names one of the question errors' tags. */
export const QuestionRefused = Schema.TaggedStruct("QuestionRefused", {
  questionId: QuestionId,
  refusal: Schema.Literals([
    "QuestionOutsideCatalogue",
    "QuestionPlanningFailed",
    "QuestionNoQueryFits",
    "QuestionPastDailyLimit",
  ]),
});
export type QuestionRefused = typeof QuestionRefused.Type;

/** The kernel's rows and figures, and the model's text marked as an interpretation. */
export const AnswerRecorded = Schema.TaggedStruct("AnswerRecorded", {
  questionId: QuestionId,
  query: PlannedQuery,
  /** Each row as JSON: `Schema.toCodecJson(answerRowOf(pack))` encoded it, and decodes it back. */
  rows: Schema.Array(Schema.Json),
  rowIds: Schema.Array(Schema.NonEmptyString),
  /** The kernel's figures; a money Sum also names its price-list versions and bases (story 101, optional keys). */
  figures: Schema.Array(AnswerFigure),
  /** The model's text and the row ids it cites; absent when the interpreting run gave none or cited another row. */
  interpretation: Schema.optionalKey(
    Schema.Struct({ text: Schema.NonEmptyString, citedRowIds: Schema.Array(Schema.NonEmptyString) }),
  ),
});
export type AnswerRecorded = typeof AnswerRecorded.Type;

export const questionEvents = [QuestionReceived, QuestionRefused, AnswerRecorded] as const;
