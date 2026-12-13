import type { EnergyPerDecision } from "@kernel/domain/messages/out/exports/energy";
import { describe, expect, it } from "vitest";
import { countNumber, groupDigits, LabelledNumber, moneyNumber } from "../src/ui/labelledNumber.js";
import { type Column, legendOf, Table } from "../src/ui/table.js";
import { energyExport, PRICE_LIST } from "./fixtures.js";
import { render } from "./support/render.js";

const columns: ReadonlyArray<Column> = [
  { key: "day", header: "Working day" },
  { key: "decisions", header: "Decisions", numeric: true },
  { key: "energy", header: "Energy per decision, µUSD", numeric: true },
];

const rowKey = (row: EnergyPerDecision) => `${row.workingDay}/${row.kind ?? ""}/${row.level}/${row.purpose}`;

const energyTable = (total: boolean) =>
  render((h) =>
    Table(h, {
      caption: "By working day",
      columns,
      rows: energyExport.perDecision,
      rowKey,
      cell: (row, column) =>
        column.key === "day"
          ? String(row.workingDay)
          : column.key === "decisions"
            ? LabelledNumber(h, countNumber(row.decisions))
            : LabelledNumber(h, moneyNumber(row.energy)),
      total: total ? (column) => (column.key === "day" ? "Sum, by the kernel" : null) : undefined,
      legend: [
        ...legendOf(energyExport.perDecision.flatMap((row) => [row.decisions.label, row.energy.label])).map((entry) =>
          entry.label === "converted" ? { ...entry, words: `converted, price list ${PRICE_LIST}` } : entry,
        ),
      ],
    }),
  );

describe("the table (REQ-240)", () => {
  it("draws one row per sent row, in the order sent, in .tbl-wrap > table.tbl", async () => {
    const root = await energyTable(false);
    const rows = root.querySelectorAll(".tbl-wrap > table.tbl > tbody > tr");
    expect(rows.length).toBe(energyExport.perDecision.length);
    // Sent as day 2 then day 1: the table keeps that order and sorts nothing.
    expect(Array.from(rows, (row) => row.querySelector("td")?.textContent)).toEqual(["2", "1"]);
    expect(root.querySelector("caption")?.textContent).toBe("By working day");
    expect(Array.from(root.querySelectorAll("th"), (th) => th.className)).toEqual(["", "n", "n"]);
    const cells = rows[1]?.querySelectorAll("td") ?? [];
    expect(cells[1]?.className).toBe("n");
    expect(cells[1]?.querySelector(".num")?.firstChild?.textContent).toBe("7.290");
    expect(cells[2]?.querySelector(".trust")?.getAttribute("data-trust")).toBe("estimated");
  });

  it("has no total row unless the export sent one, and computes none", async () => {
    expect((await energyTable(false)).querySelector("tfoot")).toBeNull();
    const withTotal = await energyTable(true);
    expect(withTotal.querySelectorAll("tfoot > tr").length).toBe(1);
    expect(withTotal.querySelector("tfoot td")?.textContent).toBe("Sum, by the kernel");
  });

  it("puts a legend of the marks used under the table, in the legend's order", async () => {
    const root = await energyTable(false);
    const legend = root.querySelector(".tbl-wrap + .legend");
    expect(Array.from(legend?.querySelectorAll(".trust") ?? [], (mark) => mark.getAttribute("data-trust"))).toEqual([
      "counted",
      "converted",
      "estimated",
    ]);
    expect(legend?.textContent).toContain(`converted, price list ${PRICE_LIST}`);
    expect(legend?.textContent).toContain("counted by the kernel");
  });

  it("draws no legend when no mark is used", async () => {
    const root = await render((h) =>
      Table(h, {
        caption: "Ids",
        columns: [{ key: "id", header: "Id" }],
        rows: ["a", "b"],
        rowKey: (row) => row,
        cell: (row) => row,
        legend: [],
      }),
    );
    expect(root.querySelector(".legend")).toBeNull();
    expect(groupDigits(7290)).toBe("7.290");
  });
});
