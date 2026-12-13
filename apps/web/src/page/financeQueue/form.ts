/**
 * The verdict form's model and rules (story 43, REQ-247, REQ-552, AD-16): what a person has chosen and typed, which
 * answers are missing, and the choices a row's form offers.
 *
 * - The draft starts empty: no verdict, band, clause or category chosen, no reason. Nothing about the receipt is
 *   filled in for the person (AD-16).
 * - `missingOf` lists every missing answer, in the form's order, so the first one takes the focus. A reason of spaces
 *   only is missing; a reason is sent as typed.
 * - `choicesOf` is the one function that turns a row into its form's choices: the bands, clauses and categories of the
 *   choice set the row names, as sent. The policy is narrowed with the pack's `Policy` Schema; a set that is missing or
 *   does not decode gives nothing, and the form stays closed.
 */
import { Policy } from "@kernel/receipts/policy";
import { Option, Schema } from "effect";
import type { FinanceQueueExport, FinanceQueueRow, Verdict } from "./queries.js";

export const Draft = Schema.Struct({
  /** `""` until the person chooses. */
  verdict: Schema.Literals(["", "accept", "reject"]),
  band: Schema.String,
  clause: Schema.String,
  category: Schema.String,
  reason: Schema.String,
});
export type Draft = typeof Draft.Type;

export const emptyDraft: Draft = { verdict: "", band: "", clause: "", category: "", reason: "" };

/** The form's answers, in the order the form shows them. */
export const FieldName = Schema.Literals(["verdict", "band", "clause", "category", "reason"]);
export type FieldName = typeof FieldName.Type;

export const fieldOrder: ReadonlyArray<FieldName> = ["verdict", "band", "clause", "category", "reason"];

/** The line under a missing answer. */
export const missingWords: { readonly [F in FieldName]: string } = {
  verdict: "Choose accept or reject.",
  band: "Choose the amount band you see.",
  clause: "Choose the clause you see.",
  category: "Choose the category you see.",
  reason: "Write your reason.",
};

/** Every missing answer, in the form's order. */
export const missingOf = (draft: Draft): ReadonlyArray<FieldName> =>
  fieldOrder.filter((name) => (name === "reason" ? draft.reason.trim() === "" : draft[name] === ""));

/** The complete form, ready to send, or nothing while an answer is missing. */
export const completeOf = (
  draft: Draft,
): Option.Option<{
  readonly verdict: Verdict;
  readonly band: string;
  readonly clause: string;
  readonly category: string;
  readonly reason: string;
}> =>
  draft.verdict === "" || missingOf(draft).length > 0
    ? Option.none()
    : Option.some({
        verdict: draft.verdict,
        band: draft.band,
        clause: draft.clause,
        category: draft.category,
        reason: draft.reason,
      });

/** One option of a select: what is sent, and what is shown. */
export const Choice = Schema.Struct({ value: Schema.String, text: Schema.String });
export type Choice = typeof Choice.Type;

/** What a row's form may choose from. */
export const Choices = Schema.Struct({
  bands: Schema.Array(Choice),
  clauses: Schema.Array(Choice),
  categories: Schema.Array(Choice),
});
export type Choices = typeof Choices.Type;

const decodePolicy = Schema.decodeUnknownOption(Policy);

/**
 * The bands, clauses and categories of the choice set `row` names: a band by its id with its label, a clause by its
 * id with its id and title, a category by its name. Nothing when the export holds no such set or its policy is not
 * the pack's.
 */
export const choicesOf = (row: FinanceQueueRow, exported: FinanceQueueExport): Option.Option<Choices> => {
  const set = exported.choices.find((choices) => choices.key === row.choices);
  if (set === undefined) return Option.none();
  return Option.map(decodePolicy(set.policy), (policy) => ({
    bands: policy.bands.map((band) => ({ value: band.id, text: band.label })),
    clauses: policy.clauses.map((clause) => ({ value: clause.id, text: `${clause.id} ${clause.title}` })),
    categories: set.categories.map((category) => ({ value: category, text: category })),
  }));
};
