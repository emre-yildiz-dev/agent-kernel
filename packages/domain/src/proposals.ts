/**
 * The proposals every domain pack shares (story 4), and the recorded inputs of the shared identities. Each proposal
 * carries a stable `identifier`: the gateway passes it as the structured output's name. Decode a proposal with
 * `strict` (see `decode.ts`).
 */
import { Schema } from "effect";
import { MemoryVersionId, PrecedentId, PriceListVersionId, QuestionId } from "./ids.js";
import { LabelledCount, PriceBasis } from "./numbers.js";
import { ExportName } from "./query.js";
import { Kind } from "./vocabulary.js";

/**
 * The budget limit a run was handed, in integer micro-USD (AD-8, story 69): a setting the run is told, not a metered
 * quantity, so it carries no trust label (AD-9).
 */
export const BudgetLimit = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
export type BudgetLimit = typeof BudgetLimit.Type;

/** A ruling on an unclear policy rule. A pack's decision proposal may carry one in `precedent`. */
export const Precedent = Schema.Struct({
  /** The policy rule the ruling interprets. */
  policyRef: Schema.NonEmptyString,
  ruling: Schema.NonEmptyString,
}).annotate({ identifier: "Precedent" });
export type Precedent = typeof Precedent.Type;

/** The distiller's proposal: statements, each citing the precedents it came from (AD-12). */
export const MergedEntry = Schema.Struct({
  statements: Schema.NonEmptyArray(
    Schema.Struct({ text: Schema.NonEmptyString, sourceIds: Schema.NonEmptyArray(PrecedentId) }),
  ),
}).annotate({ identifier: "MergedEntry" });
export type MergedEntry = typeof MergedEntry.Type;

/**
 * What a distiller run answers (story 59, REQ-557, architecture 1.6.28): `MergedEntry`'s statements, but the list may
 * be empty. An empty list declines the merge (the distillation is abandoned as `declined`, not as malformed output);
 * only a non-empty one is read through `MergedEntry`, which is what a merge commits and the export shows.
 */
export const DistillerProposal = Schema.Struct({
  statements: Schema.Array(
    Schema.Struct({ text: Schema.NonEmptyString, sourceIds: Schema.NonEmptyArray(PrecedentId) }),
  ),
}).annotate({ identifier: "DistillerProposal" });
export type DistillerProposal = typeof DistillerProposal.Type;

/** The analyst's interpreting proposal: text that cites row ids (AD-21). */
export const Interpretation = Schema.Struct({
  text: Schema.NonEmptyString,
  citedRowIds: Schema.Array(Schema.NonEmptyString),
}).annotate({ identifier: "Interpretation" });
export type Interpretation = typeof Interpretation.Type;

/**
 * What a distiller run was handed, as the record holds it. `budgetLimit` is the run's limit in integer micro-USD
 * (story 69, REQ-443): `RunStarted` shows what the run was told, never what it spent.
 */
export const DistillerInput = Schema.Struct({
  kind: Kind,
  memoryVersionId: MemoryVersionId,
  precedentIds: Schema.Array(PrecedentId),
  budgetLimit: BudgetLimit,
});
export type DistillerInput = typeof DistillerInput.Type;

/** What a planning run was handed: the question and the exports of the asker's catalogue. Tagged, so that the
 * analyst's two inputs never overlap. */
export const PlanningInput = Schema.TaggedStruct("Planning", {
  questionId: QuestionId,
  exports: Schema.Array(ExportName),
  budgetLimit: BudgetLimit,
});
export type PlanningInput = typeof PlanningInput.Type;

/**
 * A figure the kernel computed for an answer (a count or a sum), with its label (story 68, AD-21 rule 5). A Sum that
 * adds money also names each price-list version it covers and each basis it covers (story 101, REQ-595): `billed`,
 * `list-price equivalent`, or both. Both keys are optional: a count, a token sum, an empty sum, and every figure
 * recorded before them carry neither. Declared here, not in the answer export, so that this module and the question
 * events name it without an import cycle (the answer export reaches this module through `memory.ts`);
 * `messages/out/exports/answer.ts` re-exports it.
 */
export const AnswerFigure = Schema.Struct({
  name: Schema.NonEmptyString,
  value: LabelledCount,
  priceListVersionIds: Schema.optionalKey(Schema.Array(PriceListVersionId)),
  bases: Schema.optionalKey(Schema.Array(PriceBasis)),
});
export type AnswerFigure = typeof AnswerFigure.Type;

/**
 * What an interpreting run was handed: the question, the rows' ids, the kernel's figures with their labels, and the
 * budget limit. Tagged, as `PlanningInput`.
 */
export const InterpretingInput = Schema.TaggedStruct("Interpreting", {
  questionId: QuestionId,
  rowIds: Schema.Array(Schema.NonEmptyString),
  figures: Schema.Array(AnswerFigure),
  budgetLimit: BudgetLimit,
});
export type InterpretingInput = typeof InterpretingInput.Type;
