/**
 * The analyst's interpreting run (story 8, AD-21 rule 4): it is handed the question, the rows the kernel fetched and
 * the figures the kernel computed, and returns text that cites row ids. It sees no setting and no earlier answer.
 */

import { QuestionId } from "@kernel/domain/ids";
import { LabelledCount, NonNegativeInt } from "@kernel/domain/numbers";
import { Interpretation } from "@kernel/domain/proposals";
import type { SharedIdentity } from "@kernel/domain/vocabulary";
import { Schema } from "effect";
import { type Bundle, renderPrompt } from "../bundle.js";

export const identity = "analyst" satisfies SharedIdentity;

/** What an interpreting run is handed. `budgetLimit` is integer micro-USD, read by the gateway and never rendered. */
export const Input = Schema.TaggedStruct("Interpreting", {
  question: Schema.Struct({ questionId: QuestionId, text: Schema.NonEmptyString }),
  rows: Schema.Array(
    Schema.Struct({ rowId: Schema.NonEmptyString, values: Schema.Record(Schema.String, Schema.Json) }),
  ),
  /** As `AnswerRecorded` holds them: a name and a labelled count. */
  figures: Schema.Array(Schema.Struct({ name: Schema.NonEmptyString, value: LabelledCount })),
  budgetLimit: NonNegativeInt,
});
export type Input = typeof Input.Type;

/** The interpretation. Decode it with `strict` from `@kernel/domain/decode`. */
export const Proposal = Interpretation;
export type Proposal = typeof Proposal.Type;

/** The input's content, in a fixed key order. A row's values keep the order the kernel fetched them in. */
const show = (input: Input): string =>
  JSON.stringify({
    question: { questionId: input.question.questionId, text: input.question.text },
    rows: input.rows.map((row) => ({ rowId: row.rowId, values: row.values })),
    figures: input.figures.map((figure) => ({
      name: figure.name,
      value: { value: figure.value.value, label: figure.value.label },
    })),
  });

export const render = (input: Input, bundle: Bundle<Input, Proposal>) => renderPrompt(bundle, show, input);
