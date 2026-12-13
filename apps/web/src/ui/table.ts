/**
 * A table of an export's rows (story 31, REQ-240, AD-20). One row per sent row, in the order the export sent them.
 * A total row exists only when the export sends one: the caller passes `total` only then, and the table sums nothing.
 * Under the table, a legend of the trust marks its cells use. DESIGN.md, "Table"; kernel.css section 6.
 */
import type { TrustLabel } from "@kernel/domain/numbers";
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { trustOrder, trustWords } from "./labelledNumber.js";

export type Column = Readonly<{
  /** Names the column for the caller's `cell`. */
  key: string;
  header: string;
  /** A column of figures: set to the right (`.n`). */
  numeric?: boolean;
}>;

/** One mark of the legend, with its words. A converted mark names its price list here. */
export type LegendEntry = Readonly<{ label: TrustLabel; words?: string }>;

export type TableOptions<M, Row> = Readonly<{
  caption: string;
  columns: ReadonlyArray<Column>;
  rows: ReadonlyArray<Row>;
  /** A key per row, so a refetch keeps each row's node. */
  rowKey: (row: Row) => string;
  cell: (row: Row, column: Column) => View.Input<M>;
  /** The export's own total row, when it sent one: the content of its cell in each column. */
  total?: ((column: Column) => View.Input<M>) | undefined;
  /** The marks the cells use. Each label is listed once, in the legend's fixed order. */
  legend: ReadonlyArray<LegendEntry>;
}>;

const cellClass = (column: Column) => (column.numeric === true ? "n" : undefined);

/**
 * The labels of the marks used, once each, in the order `trustOrder` gives. For the caller that collects the labels
 * its cells carry: `legendOf(rows.flatMap((row) => [row.calls.label, row.cost.label]))`.
 */
export const legendOf = (labels: Iterable<TrustLabel>): ReadonlyArray<LegendEntry> => {
  const used = new Set(labels);
  return trustOrder.filter((label) => used.has(label)).map((label) => ({ label }));
};

/** `div.tbl-wrap > table.tbl`, then the legend when any mark is used. */
export const Table = <M, Row>(h: Html.H<M>, options: TableOptions<M, Row>) => {
  const head = h.thead.children(
    h.tr.children(
      options.columns.map((column) => h.th.key(column.key).class(cellClass(column)).children(column.header)),
    ),
  );
  const body = h.tbody.children(
    options.rows.map((row) =>
      h.tr
        .key(options.rowKey(row))
        .children(
          options.columns.map((column) =>
            h.td.key(column.key).class(cellClass(column)).children(options.cell(row, column)),
          ),
        ),
    ),
  );
  const total = options.total;
  const foot =
    total === undefined
      ? null
      : h.tfoot.children(
          h.tr.children(
            options.columns.map((column) => h.td.key(column.key).class(cellClass(column)).children(total(column))),
          ),
        );
  const table = h.div
    .class("tbl-wrap")
    .children(h.table.class("tbl").children(h.caption.children(options.caption), head, body, foot));
  const legend =
    options.legend.length === 0
      ? null
      : h.p
          .class("legend")
          .attr("aria-label", "Trust labels")
          .children(
            legendOf(options.legend.map((entry) => entry.label)).map(({ label }) =>
              h.span
                .key(label)
                .class("trust")
                .attr("data-trust", label)
                .children(options.legend.find((entry) => entry.label === label)?.words ?? trustWords[label]),
            ),
          );
  return [table, legend] as const;
};
