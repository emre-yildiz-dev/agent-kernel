/** Inputs, proposals and bundles for the agents' tests, decoded through their own Schemas. */
import { Schema } from "effect";
import * as interpreting from "../src/analyst/interpreting.js";
import * as planning from "../src/analyst/planning.js";
import type { Bundle } from "../src/bundle.js";
import * as distiller from "../src/distiller.js";

export const UUID7 = "01890a5d-ac96-774b-bcce-b302099a8057";
export const UUID7_B = "01890a5d-ac96-774b-bcce-b302099a8058";

export const distillerInput: distiller.Input = Schema.decodeUnknownSync(distiller.Input)({
  kind: "meals/low/4.2",
  precedents: [
    { precedentId: UUID7, precedent: { policyRef: "4.2", ruling: "A team dinner counts as a meal." } },
    { precedentId: UUID7_B, precedent: { policyRef: "4.2", ruling: "Alcohol is never refunded." } },
  ],
  budgetLimit: 40_000,
});

export const distillerProposal: distiller.Proposal = Schema.decodeUnknownSync(distiller.Proposal)({
  statements: [{ text: "A team dinner counts as a meal, without alcohol.", sourceIds: [UUID7, UUID7_B] }],
});

export const planningInput: planning.Input = Schema.decodeUnknownSync(planning.Input)({
  _tag: "Planning",
  question: { questionId: UUID7, text: "How many of my receipts were rejected this week?" },
  catalogue: ["jobs", "trace"],
  budgetLimit: 20_000,
});

export const planningProposal: planning.Proposal = Schema.decodeUnknownSync(planning.Proposal)({
  _tag: "jobs",
  filters: { fromDay: 3, toDay: 7 },
  aggregate: { _tag: "Count" },
  rowCap: 50,
});

export const interpretingInput: interpreting.Input = Schema.decodeUnknownSync(interpreting.Input)({
  _tag: "Interpreting",
  question: { questionId: UUID7, text: "How many of my receipts were rejected this week?" },
  rows: [
    { rowId: "row-1", values: { outcome: "reject", day: 4 } },
    { rowId: "row-2", values: { outcome: "accept", day: 5 } },
  ],
  figures: [{ name: "count", value: { value: 1, label: "counted" } }],
  budgetLimit: 20_000,
});

export const interpretingProposal: interpreting.Proposal = Schema.decodeUnknownSync(interpreting.Proposal)({
  text: "One receipt was rejected.",
  citedRowIds: ["row-1"],
});

/** A student-level bundle with one example: the input itself, with its proposal. */
export const bundleOf = <I, O>(input: I, proposal: O, suffix = "A"): Bundle<I, O> => ({
  level: "student",
  instructions: `Instructions ${suffix}.`,
  examples: [{ input, proposal }],
});
