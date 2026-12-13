/**
 * The citation check of a question's answer (story 68, REQ-310, AD-21 rule 4): the analyst's interpretation is kept
 * only if every row id it cites is among the rows the kernel fetched. Otherwise the answer keeps its rows and figures
 * and drops the text.
 *
 * Pure (INV-14): values in, a value out; no service.
 *
 * @module
 */
import type { ModelInterpretation } from "@kernel/domain/messages/out/exports/answer";

/** Whether every cited row id is one of `rowIds`. Citing nothing cites no row outside them. */
export const citesOnlyRows = (citedRowIds: ReadonlyArray<string>, rowIds: ReadonlyArray<string>): boolean => {
  const known = new Set(rowIds);
  return citedRowIds.every((id) => known.has(id));
};

/** The interpretation if it cites only the rows' ids, else undefined: the answer then shows the rows without text. */
export const keepInterpretation = (
  rows: ReadonlyArray<{ readonly rowId: string }>,
  interpretation: ModelInterpretation | undefined,
): ModelInterpretation | undefined =>
  interpretation !== undefined &&
  citesOnlyRows(
    interpretation.citedRowIds,
    rows.map((row) => row.rowId),
  )
    ? interpretation
    : undefined;
