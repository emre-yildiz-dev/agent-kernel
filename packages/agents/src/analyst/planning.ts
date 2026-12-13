/**
 * The analyst's planning run (story 8, AD-21 rule 2): it is handed the question and the exports of the asker's
 * catalogue, and proposes one planned query. It sees no row, no record text and no earlier turn.
 *
 * The question's text is untrusted (story 69): it travels in a user message of its own, the LAST one, apart from the
 * catalogue, so that nothing reads the catalogue's export names as words of the question.
 */

import { QuestionId } from "@kernel/domain/ids";
import { NonNegativeInt } from "@kernel/domain/numbers";
import { ExportName, PlannedQuery } from "@kernel/domain/query";
import type { SharedIdentity } from "@kernel/domain/vocabulary";
import { Schema } from "effect";
import type * as Prompt from "effect/ai/Prompt";
import type { Bundle } from "../bundle.js";

export const identity = "analyst" satisfies SharedIdentity;

/** What a planning run is handed. `budgetLimit` is integer micro-USD, read by the gateway and never rendered. */
export const Input = Schema.TaggedStruct("Planning", {
  question: Schema.Struct({ questionId: QuestionId, text: Schema.NonEmptyString }),
  catalogue: Schema.NonEmptyArray(ExportName),
  budgetLimit: NonNegativeInt,
});
export type Input = typeof Input.Type;

/** The planned query. Decode it with `strict` from `@kernel/domain/decode`. */
export const Proposal = PlannedQuery;
export type Proposal = typeof Proposal.Type;

/** The input's two user messages: first the question's id with the catalogue, then the question's text alone. */
const show = (input: Input): ReadonlyArray<Prompt.MessageEncoded> => [
  { role: "user", content: JSON.stringify({ questionId: input.question.questionId, catalogue: input.catalogue }) },
  { role: "user", content: JSON.stringify({ question: input.question.text }) },
];

/**
 * The prompt: the bundle's instructions as the system message; each example (its two user messages, then its
 * proposal as the assistant's) unless the level is teacher; then the input's two user messages, the question's text
 * LAST. The budget limit is never rendered.
 */
export const render = (input: Input, bundle: Bundle<Input, Proposal>): ReadonlyArray<Prompt.MessageEncoded> => [
  { role: "system", content: bundle.instructions },
  ...(bundle.level === "teacher"
    ? []
    : bundle.examples.flatMap(
        (example): ReadonlyArray<Prompt.MessageEncoded> => [
          ...show(example.input),
          { role: "assistant", content: JSON.stringify(example.proposal) },
        ],
      )),
  ...show(input),
];
