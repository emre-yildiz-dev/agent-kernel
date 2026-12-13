/**
 * The scripted analyst (story 9, AD-21 rule 9): a fixed query per keyword for the planning run, a fixed text for the
 * interpreting run. A question that names no export plans `NoQuery` (story 69, REQ-548). A question that names energy
 * and a total plans the Sum of the energy rows' `microUsd` (story 44, REQ-327); every other plan is unchanged.
 */
import type { Interpretation } from "@kernel/domain/proposals";
import { ExportName, PlannedQuery } from "@kernel/domain/query";
import { Schema } from "effect";

/** The keyword that names each export in a question. Matched case-insensitively, in the order of `ExportName`. */
export const keywords: Readonly<Record<ExportName, string>> = {
  jobs: "jobs",
  trace: "trace",
  financeQueue: "finance queue",
  energy: "energy",
  cost: "cost",
  evals: "evals",
  settingsLog: "settings log",
  memory: "memory",
  drill: "drill",
};

/** The export whose keyword the question holds first in `ExportName` order, if any. */
export const exportOf = (question: string): ExportName | undefined => {
  const text = question.toLowerCase();
  return ExportName.literals.find((name) => text.includes(keywords[name]));
};

const decodeQuery = Schema.decodeUnknownSync(PlannedQuery);

/** The fixed planned query for an export: no filters, a count (every export allows one), 50 rows. */
export const fixedQuery = (name: ExportName): PlannedQuery =>
  decodeQuery({ _tag: name, filters: {}, aggregate: { _tag: "Count" }, rowCap: 50 });

/** The planned query of a question that names no export: no catalogue query fits (REQ-548). */
export const noQuery: PlannedQuery = decodeQuery({ _tag: "NoQuery" });

/**
 * The planned query of an energy question that asks for a total: every energy row from working day 0 (the simulation's
 * seed day, a day like any other) to the last recorded day, with the Sum of `microUsd`.
 */
export const energySumQuery: PlannedQuery = decodeQuery({
  _tag: "energy",
  filters: { fromDay: 0 },
  aggregate: { _tag: "Sum", field: "microUsd" },
  rowCap: 50,
});

/**
 * The scripted plan of a question: `NoQuery` when it names no export; the energy Sum when its export is energy and it
 * holds the word "total"; else the export's fixed query.
 */
export const plannedQueryOf = (question: string): PlannedQuery => {
  const name = exportOf(question);
  if (name === undefined) return noQuery;
  if (name === "energy" && question.toLowerCase().includes("total")) return energySumQuery;
  return fixedQuery(name);
};

/** The fixed interpretation: a text that cites no row. */
export const fixedInterpretation: Interpretation = {
  text: "Scripted interpretation: the rows above answer the question.",
  citedRowIds: [],
};
