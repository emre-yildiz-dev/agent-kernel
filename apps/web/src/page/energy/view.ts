/**
 * The energy screen's view functions (story 44, REQ-249, REQ-243, INV-9, INV-20), in the classes of `kernel.css` and
 * the regions of mockup 04 in order: the title and the filters, the lede, the chart card, the table by working day.
 * Then human minutes by working day, and what the export sends beside the sums. Stateless: the page owns the filters.
 *
 * Every value is drawn as the export sent it, with the mark of the label it came with; each table has a legend, and a
 * converted mark names its price list there. Nothing is summed, averaged or divided. Filtering the rows by the chosen
 * kind, level and purpose, ordering a line's points by working day and scaling a value to pixels are not computing.
 *
 * The mockup's energy per decision (a ratio), its per-purpose and per-level split columns, its "All levels" line, its
 * promotion and demotion marks and its "All kinds" table are figures the export does not send: the table shows the
 * sent `decisions` and `energy` of each row instead, and the line is drawn only when the kept rows share one kind,
 * level and purpose, one row per working day. A question's own cost (`perQuestion`) is the cost screen's, never shown here.
 */
import type { Money, MoneyBasis, TrustLabel } from "@kernel/domain/numbers";
import type { Level } from "@kernel/domain/vocabulary";
import { AsyncResult } from "effect/reactivity";
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import type { Failure } from "../../api/failure.js";
import {
  basisOfAll,
  basisSuffix,
  countNumber,
  groupDigits,
  LabelledNumber,
  type LabelledNumberOptions,
  trustWords,
} from "../../ui/labelledNumber.js";
import { banner, icon } from "../../ui/shell.js";
import { type Column, type LegendEntry, Table } from "../../ui/table.js";
import { workingDayText } from "../../ui/workingDay.js";
import type { EnergyExport, EnergyRow } from "./queries.js";

type H<M> = Html.H<M>;

// FILTERS

/** The chosen kind, level and purpose; `""` is "all". */
export type EnergyFilters = Readonly<{ kind: string; level: string; purpose: string }>;

export const allRows: EnergyFilters = { kind: "", level: "", purpose: "" };

/** The rows the filters keep, in the export's order. A row without a kind or a level does not match that filter. */
export const filterRows = (rows: ReadonlyArray<EnergyRow>, filters: EnergyFilters): ReadonlyArray<EnergyRow> =>
  rows.filter(
    (row) =>
      (filters.kind === "" || row.kind === filters.kind) &&
      (filters.level === "" || row.level === filters.level) &&
      (filters.purpose === "" || row.purpose === filters.purpose),
  );

/** The distinct values the rows hold, in the order they first appear. */
const valuesOf = <A extends string>(values: ReadonlyArray<A | undefined>): ReadonlyArray<A> => [
  ...new Set(values.filter((value): value is A => value !== undefined)),
];

/** Whether the rows hold at most one row per working day. */
export const oneRowPerDay = (rows: ReadonlyArray<EnergyRow>): boolean =>
  new Set(rows.map((row) => row.workingDay)).size === rows.length;

/**
 * Whether the rows draw one line: they share one kind, one level and one purpose, and hold one row per working day.
 * Rows of different keys are never joined into one line.
 */
export const drawsOneLine = (rows: ReadonlyArray<EnergyRow>): boolean =>
  rows.length > 0 &&
  oneRowPerDay(rows) &&
  rows.every((row) => row.kind === rows[0]?.kind && row.level === rows[0]?.level && row.purpose === rows[0]?.purpose);

// WORDS

const levelWords: Readonly<Record<Level, string>> = { student: "Student level", teacher: "Teacher level" };
const purposeWords: Readonly<Record<EnergyRow["purpose"], string>> = {
  live: "Live",
  shadow: "Shadow",
  replay: "Replay share",
};

/** The price lists a set of sums names, once each, in order. */
const priceListsOf = (
  sums: ReadonlyArray<{ readonly energy: Money; readonly priceListVersionIds?: ReadonlyArray<string> }>,
) => valuesOf(sums.flatMap((sum) => [sum.energy.priceListVersionId, ...(sum.priceListVersionIds ?? [])]));

/**
 * A label's words with the price lists its money names, then the money's basis when any carries one (story 63):
 * "converted, price list 0189…, list-price equivalent: subscription".
 */
const moneyWords = (label: TrustLabel, priceLists: ReadonlyArray<string>, basis?: MoneyBasis): string =>
  priceLists.length === 0
    ? trustWords[label]
    : `${trustWords[label]}, price ${priceLists.length === 1 ? "list" : "lists"} ${priceLists.join(", ")}${basisSuffix(basis)}`;

/** Metered money as a table cell: grouped digits (the column header names µUSD), its mark, its price list in the title. */
const moneyCell = (money: Money): LabelledNumberOptions => ({
  text: groupDigits(money.microUsd),
  label: money.label,
  title: `${trustWords[money.label]}, price list ${money.priceListVersionId}${basisSuffix(money.basis)}`,
});

type Sum = { readonly energy: Money; readonly priceListVersionIds?: ReadonlyArray<string> };

/** Each money label the sums carry, with the price lists of the sums sent with that label only. */
const moneyLabelsOf = (sums: ReadonlyArray<Sum>): ReadonlyArray<readonly [TrustLabel, string]> =>
  valuesOf(sums.map((sum) => sum.energy.label)).map((label) => {
    const withLabel = sums.filter((sum) => sum.energy.label === label);
    const basis = basisOfAll(withLabel.map((sum) => sum.energy.basis));
    return [label, moneyWords(label, priceListsOf(withLabel), basis)] as const;
  });

/** The legend of a table whose money cells are `sums` and whose counts carry `counts`. */
const legendFor = (sums: ReadonlyArray<Sum>, counts: ReadonlyArray<TrustLabel>): ReadonlyArray<LegendEntry> => [
  ...moneyLabelsOf(sums).map(([label, words]) => ({ label, words })),
  ...counts.map((label) => ({ label })),
];

const absent = <M>(h: H<M>, text: string) => h.span.class("none").children(text);

const kindCell = <M>(h: H<M>, kind: string | undefined) => (kind === undefined ? absent(h, "no kind") : kind);

const levelCell = <M>(h: H<M>, level: Level | undefined) =>
  level === undefined
    ? absent(h, "no level")
    : h.span.class("level").attr("data-level", level).children(levelWords[level]);

// THE HEAD

export type HeadOptions<M> = Readonly<{
  /** The rows the filters choose from; none while loading. */
  rows: ReadonlyArray<EnergyRow>;
  filters: EnergyFilters;
  onKind: (value: string) => M;
  onLevel: (value: string) => M;
  onPurpose: (value: string) => M;
}>;

const select = <M>(
  h: H<M>,
  label: string,
  all: string,
  value: string,
  options: ReadonlyArray<readonly [string, string]>,
  onChange: (value: string) => M,
) =>
  h.select
    .class("select select--inline")
    .attr("aria-label", label)
    .value(value)
    .on("change", ({ value }) => onChange(value))
    .children(
      h.option.attr("value", "").children(all),
      options.map(([option, text]) => h.option.key(option).attr("value", option).children(text)),
    );

/** `header.view-head`: the title, the three filters (their options are the values the rows hold), the lede. */
export const energyHead = <M>(h: H<M>, options: HeadOptions<M>) => {
  const { rows, filters } = options;
  const kinds = valuesOf([...rows.map((row) => row.kind), filters.kind === "" ? undefined : filters.kind]);
  const levels = valuesOf<string>([...rows.map((row) => row.level), filters.level === "" ? undefined : filters.level]);
  const purposes = valuesOf<string>([
    ...rows.map((row) => row.purpose),
    filters.purpose === "" ? undefined : filters.purpose,
  ]);
  return h.header.class("view-head").children(
    h.h1.class("view-title").children("Energy per decision"),
    h.div.class("view-tools").children(
      select(
        h,
        "Kind",
        "All kinds",
        filters.kind,
        kinds.map((kind) => [kind, kind] as const),
        options.onKind,
      ),
      select(
        h,
        "Level",
        "All levels",
        filters.level,
        levels.map((level) => [level, levelWords[level as Level] ?? level] as const),
        options.onLevel,
      ),
      select(
        h,
        "Purpose",
        "All purposes",
        filters.purpose,
        purposes.map((purpose) => [purpose, purposeWords[purpose as EnergyRow["purpose"]] ?? purpose] as const),
        options.onPurpose,
      ),
    ),
    h.p
      .class("view-lede")
      .children(
        "Energy is the cost of every metered call a decision caused, checking included. Finance time is reported beside it and is never added to it.",
      ),
  );
};

// THE LINE

/** One point of a line: a working day and the value sent for it. */
export type Point = Readonly<{ workingDay: number; value: number }>;

export type LineOptions = Readonly<{
  /** Said to assistive technology before the points. */
  label: string;
  /** The unit at the top of the axis. */
  unit: string;
  points: ReadonlyArray<Point>;
}>;

const WIDTH = 880;
const HEIGHT = 220;
const LEFT = 56;
const RIGHT = 864;
const TOP = 24;
const BOTTOM = 190;

/** The x of a working day: the first day at the left, the last at the right; one day alone in the middle. */
const xOf = (day: number, first: number, last: number) =>
  first === last ? (LEFT + RIGHT) / 2 : LEFT + ((day - first) / (last - first)) * (RIGHT - LEFT);

/** The y of a value: 0 on the axis, the largest sent value at the top. */
const yOf = (value: number, largest: number) => (largest === 0 ? BOTTOM : BOTTOM - (value / largest) * (BOTTOM - TOP));

const at = (n: number) => n.toFixed(1);

/**
 * `svg.spark`: one line through the points in working-day order, a dot on each, the axis with two ticks (0 and the
 * largest sent value) and the working days under it. Only scaling: no value is derived.
 */
export const lineChart = <M>(h: H<M>, options: LineOptions) => {
  const points = [...options.points].sort((a, b) => a.workingDay - b.workingDay);
  const first = points[0]?.workingDay ?? 0;
  const last = points[points.length - 1]?.workingDay ?? 0;
  const largest = points.reduce((top, point) => Math.max(top, point.value), 0);
  const xy = points.map((point) => [xOf(point.workingDay, first, last), yOf(point.value, largest)] as const);
  const dayLabels =
    points.length <= 16 ? points : [points[0], points[points.length - 1]].filter((p) => p !== undefined);
  const said = points.map((point) => `working day ${point.workingDay}, ${groupDigits(point.value)}`).join("; ");
  return h.svg
    .class("spark")
    .attrs({ viewBox: `0 0 ${WIDTH} ${HEIGHT}`, role: "img", "aria-label": `${options.label}: ${said}.` })
    .children(
      h.svgText.attrs({ x: String(LEFT - 6), y: "14", "text-anchor": "end" }).children(options.unit),
      h.line.class("axis").attrs({ x1: String(LEFT), y1: String(BOTTOM), x2: String(RIGHT), y2: String(BOTTOM) }),
      h.svgText.attrs({ x: String(LEFT - 6), y: at(BOTTOM + 3.5), "text-anchor": "end" }).children("0"),
      largest === 0
        ? null
        : [
            h.line.class("grid").attrs({ x1: String(LEFT), y1: String(TOP), x2: String(RIGHT), y2: String(TOP) }),
            h.svgText
              .attrs({ x: String(LEFT - 6), y: at(TOP + 3.5), "text-anchor": "end" })
              .children(groupDigits(largest)),
          ],
      h.svgText.attrs({ x: String(LEFT - 6), y: String(HEIGHT - 8), "text-anchor": "end" }).children("day"),
      dayLabels.map((point) =>
        h.svgText
          .key(`day-${point.workingDay}`)
          .attrs({ x: at(xOf(point.workingDay, first, last)), y: String(HEIGHT - 8), "text-anchor": "middle" })
          .children(String(point.workingDay)),
      ),
      h.polyline.class("line").attr("points", xy.map(([x, y]) => `${at(x)},${at(y)}`).join(" ")),
      xy.map(([x, y], i) =>
        h.circle
          .key(String(i))
          .class("dot")
          .attrs({ cx: at(x), cy: at(y), r: "3" }),
      ),
    );
};

/** The marks of a figure's unit, each with its words: the labels its values were sent with. */
const captionMarks = <M>(h: H<M>, labels: ReadonlyArray<readonly [TrustLabel, string]>) =>
  labels.map(([label, words]) =>
    h.span.key(label).class("trust").attrs({ "data-trust": label, title: words }).children(words),
  );

/** The filters that are still "all", in words, for the sentence that says which filters draw the line. */
const missingFilters = (filters: EnergyFilters): ReadonlyArray<string> => [
  ...(filters.kind === "" ? ["one kind"] : []),
  ...(filters.level === "" ? ["one level"] : []),
  ...(filters.purpose === "" ? ["one purpose"] : []),
];

const andList = (parts: ReadonlyArray<string>): string =>
  parts.length <= 1 ? (parts[0] ?? "") : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;

/** The chart card: the energy line when the rows share one key, one per working day; human minutes on its own axis. */
export const chartCard = <M>(h: H<M>, value: EnergyExport, rows: ReadonlyArray<EnergyRow>, filters: EnergyFilters) => {
  // No row: the screen's "No decisions in this range." already says so; no sentence about the line here.
  const energyFigure =
    rows.length === 0
      ? null
      : drawsOneLine(rows)
        ? h.figure.class("figure").children(
            h.figcaption
              .class("figure-cap")
              .children("Energy by working day, µUSD ", captionMarks(h, moneyLabelsOf(rows))),
            lineChart(h, {
              label: "Energy by working day, micro-USD",
              unit: "µUSD",
              points: rows.map((row) => ({ workingDay: row.workingDay, value: row.energy.microUsd })),
            }),
          )
        : h.p
            .class("muted")
            .attr("data-line", "not-drawn")
            .children(
              `The energy line is drawn for one kind, one level and one purpose, one row per working day. Choose ${andList(
                missingFilters(filters),
              )} to draw it.`,
            );
  const minutes = value.humanMinutes;
  const minutesFigure =
    minutes.length === 0
      ? null
      : h.figure.class("figure").children(
          h.figcaption.class("figure-cap").children(
            "Human minutes by working day, minutes ",
            captionMarks(
              h,
              valuesOf(minutes.map((row) => row.minutes.label)).map((label) => [label, trustWords[label]] as const),
            ),
            " A separate chart on its own axis.",
          ),
          lineChart(h, {
            label: "Human minutes by working day",
            unit: "min",
            points: minutes.map((row) => ({ workingDay: row.workingDay, value: row.minutes.value })),
          }),
        );
  if (energyFigure === null && minutesFigure === null) return null;
  return h.article
    .class("card")
    .attr("data-card", "energy-chart")
    .children(
      h.header.class("card-head").children(h.h2.class("card-title").children("Energy by working day")),
      h.div.class("card-body").children(energyFigure, minutesFigure),
    );
};

// TABLES

const dayColumn: Column = { key: "day", header: "Working day" };

/** The table by working day: one row per sent row the filters keep, decisions and energy as sent. No total row. */
export const daysCard = <M>(h: H<M>, rows: ReadonlyArray<EnergyRow>, anchorDate: string) =>
  h.article
    .class("card")
    .attr("data-card", "energy-days")
    .children(
      ...Table(h, {
        caption: "By working day",
        columns: [
          dayColumn,
          { key: "kind", header: "Kind" },
          { key: "level", header: "Level" },
          { key: "purpose", header: "Purpose" },
          { key: "decisions", header: "Decisions", numeric: true },
          { key: "energy", header: "Energy, µUSD", numeric: true },
        ],
        rows,
        rowKey: (row) => `${row.workingDay}/${row.kind ?? "-"}/${row.level ?? "-"}/${row.purpose}`,
        cell: (row, column): View.Input<M> => {
          switch (column.key) {
            case "day":
              return workingDayText(anchorDate, row.workingDay);
            case "kind":
              return kindCell(h, row.kind);
            case "level":
              return levelCell(h, row.level);
            case "purpose":
              return purposeWords[row.purpose];
            case "decisions":
              return LabelledNumber(h, countNumber(row.decisions));
            default:
              return LabelledNumber(h, moneyCell(row.energy));
          }
        },
        legend: legendFor(rows, valuesOf(rows.map((row) => row.decisions.label))),
      }),
      h.footer
        .class("card-foot")
        .children(
          h.span.children(
            "Each row is the energy of its decisions as the export sent it. A question's own cost is reported beside energy per decision, never in it.",
          ),
        ),
    );

/** Human minutes by working day, as sent. */
export const minutesCard = <M>(h: H<M>, minutes: EnergyExport["humanMinutes"], anchorDate: string) =>
  h.article
    .class("card")
    .attr("data-card", "energy-minutes")
    .children(
      ...Table(h, {
        caption: "Human minutes by working day",
        columns: [dayColumn, { key: "minutes", header: "Minutes", numeric: true }],
        rows: minutes,
        rowKey: (row) => String(row.workingDay),
        cell: (row, column): View.Input<M> =>
          column.key === "day"
            ? workingDayText(anchorDate, row.workingDay)
            : LabelledNumber(h, countNumber(row.minutes)),
        legend: valuesOf(minutes.map((row) => row.minutes.label)).map((label) => ({ label })),
      }),
    );

/** Energy of jobs that got no decision, beside the sums. */
const withoutDecisionCard = <M>(h: H<M>, rows: NonNullable<EnergyExport["withoutDecision"]>, anchorDate: string) =>
  h.article
    .class("card")
    .attr("data-card", "energy-without-decision")
    .children(
      ...Table(h, {
        caption: "Energy of jobs without a decision",
        columns: [
          dayColumn,
          { key: "kind", header: "Kind" },
          { key: "purpose", header: "Purpose" },
          { key: "jobs", header: "Jobs", numeric: true },
          { key: "energy", header: "Energy, µUSD", numeric: true },
        ],
        rows,
        rowKey: (row) => `${row.workingDay}/${row.kind ?? "-"}/${row.purpose}`,
        cell: (row, column): View.Input<M> => {
          switch (column.key) {
            case "day":
              return workingDayText(anchorDate, row.workingDay);
            case "kind":
              return kindCell(h, row.kind);
            case "purpose":
              return purposeWords[row.purpose];
            case "jobs":
              return LabelledNumber(h, countNumber(row.jobs));
            default:
              return LabelledNumber(h, moneyCell(row.energy));
          }
        },
        legend: legendFor(rows, valuesOf(rows.map((row) => row.jobs.label))),
      }),
    );

/** A working day's replay energy for a kind with no decision that day, beside the sums. */
const unallocatedCard = <M>(h: H<M>, rows: NonNullable<EnergyExport["unallocatedReplay"]>, anchorDate: string) =>
  h.article
    .class("card")
    .attr("data-card", "energy-unallocated")
    .children(
      ...Table(h, {
        caption: "Replay energy with no decision of its kind that day",
        columns: [dayColumn, { key: "kind", header: "Kind" }, { key: "energy", header: "Energy, µUSD", numeric: true }],
        rows,
        rowKey: (row) => `${row.workingDay}/${row.kind ?? "-"}`,
        cell: (row, column): View.Input<M> =>
          column.key === "day"
            ? workingDayText(anchorDate, row.workingDay)
            : column.key === "kind"
              ? kindCell(h, row.kind)
              : LabelledNumber(h, moneyCell(row.energy)),
        legend: legendFor(rows, []),
      }),
    );

/**
 * Distillation energy per kind (story 59, REQ-285), beside energy per decision and in none of its rows. Mockup 04
 * leaves it undrawn as an owner's open point; the export sends it, so it is shown as sent.
 */
const distillationCard = <M>(h: H<M>, rows: EnergyExport["distillation"]) =>
  h.article
    .class("card")
    .attr("data-card", "energy-distillation")
    .children(
      ...Table(h, {
        caption: "Distillation energy by kind, beside energy per decision",
        columns: [
          { key: "kind", header: "Kind" },
          { key: "energy", header: "Energy, µUSD", numeric: true },
        ],
        rows,
        rowKey: (row) => row.kind,
        cell: (row, column): View.Input<M> =>
          column.key === "kind" ? kindCell(h, row.kind) : LabelledNumber(h, moneyCell(row.energy)),
        legend: legendFor(rows, []),
      }),
    );

/** Decisions whose live sum names no price list, beside the sums. */
const withoutEnergyCard = <M>(h: H<M>, rows: NonNullable<EnergyExport["decisionsWithoutEnergy"]>, anchorDate: string) =>
  h.article
    .class("card")
    .attr("data-card", "energy-decisions-without-energy")
    .children(
      ...Table(h, {
        caption: "Decisions without energy",
        columns: [
          dayColumn,
          { key: "kind", header: "Kind" },
          { key: "level", header: "Level" },
          { key: "decisions", header: "Decisions", numeric: true },
        ],
        rows,
        rowKey: (row) => `${row.workingDay}/${row.kind ?? "-"}/${row.level ?? "-"}`,
        cell: (row, column): View.Input<M> => {
          switch (column.key) {
            case "day":
              return workingDayText(anchorDate, row.workingDay);
            case "kind":
              return kindCell(h, row.kind);
            case "level":
              return levelCell(h, row.level);
            default:
              return LabelledNumber(h, countNumber(row.decisions));
          }
        },
        legend: valuesOf(rows.map((row) => row.decisions.label)).map((label) => ({ label })),
      }),
    );

/** Calls without a provider report: counted beside the sums and in none of them. */
const unpricedCard = <M>(h: H<M>, unpriced: NonNullable<EnergyExport["unpricedCalls"]>) =>
  h.article
    .class("card")
    .attr("data-card", "energy-unpriced")
    .children(
      h.div
        .class("card-body")
        .children(
          h.p.children(
            "Calls without a provider report, in none of the sums: ",
            LabelledNumber(h, { ...countNumber(unpriced), word: true }),
          ),
        ),
    );

// STATES

/** Skeleton cards in the shape of the screen: a chart card and a table card. */
export const loadingEnergy = <M>(h: H<M>) =>
  h.div
    .class("stack")
    .attr("aria-busy", "true")
    .attr("aria-label", "Loading energy")
    .children(
      h.div
        .class("card")
        .children(
          h.div
            .class("card-body")
            .children(
              h.span.class("skeleton").attr("data-w", "35"),
              h.span.class("skeleton").attr("style", "block-size:12rem"),
            ),
        ),
      h.div
        .class("card")
        .children(
          h.div
            .class("card-body")
            .children(
              h.span.class("skeleton").attr("data-w", "20"),
              h.span.class("skeleton").attr("data-w", "90"),
              h.span.class("skeleton").attr("data-w", "90"),
              h.span.class("skeleton").attr("data-w", "70"),
            ),
        ),
    );

/** What makes energy per decision appear, when the export holds no decision: the filters cannot help. */
const NO_DECISION = "Energy per decision appears here once a receipt is decided.";

/** The export holds nothing yet: one icon, one sentence (mockup 04's title). */
export const noEnergy = <M>(h: H<M>) =>
  h.div
    .class("empty")
    .children(icon(h, "bolt"), h.h2.children("No decisions in this range."), h.p.children(NO_DECISION));

/**
 * No row of energy per decision to show: the filters leave none (they stay usable), or the export sends none while it
 * sends human minutes or a figure beside the sums.
 */
const noMatch = <M>(h: H<M>, why: "filters" | "export") =>
  h.div
    .class("empty")
    .attr("data-empty", why)
    .children(
      icon(h, "bolt"),
      h.h2.children("No decisions in this range."),
      h.p.children(why === "filters" ? "Choose another kind, level or purpose." : NO_DECISION),
    );

/** Whether the export holds nothing to show. */
export const isEmptyExport = (value: EnergyExport): boolean =>
  value.perDecision.length === 0 &&
  value.humanMinutes.length === 0 &&
  (value.withoutDecision ?? []).length === 0 &&
  (value.unallocatedReplay ?? []).length === 0 &&
  (value.decisionsWithoutEnergy ?? []).length === 0 &&
  value.distillation.length === 0 &&
  (value.unpricedCalls === undefined || value.unpricedCalls.value === 0);

/** The export's content: the chart card, the table by working day, human minutes, then what is beside the sums. */
export const energyContent = <M>(h: H<M>, value: EnergyExport, filters: EnergyFilters, anchorDate: string) => {
  const rows = filterRows(value.perDecision, filters);
  const withoutDecision = value.withoutDecision ?? [];
  const unallocated = value.unallocatedReplay ?? [];
  const withoutEnergy = value.decisionsWithoutEnergy ?? [];
  return h.div
    .class("stack")
    .children(
      rows.length === 0 ? noMatch(h, value.perDecision.length > 0 ? "filters" : "export") : null,
      chartCard(h, value, rows, filters),
      rows.length === 0 ? null : daysCard(h, rows, anchorDate),
      value.humanMinutes.length === 0 ? null : minutesCard(h, value.humanMinutes, anchorDate),
      withoutDecision.length === 0 ? null : withoutDecisionCard(h, withoutDecision, anchorDate),
      unallocated.length === 0 ? null : unallocatedCard(h, unallocated, anchorDate),
      withoutEnergy.length === 0 ? null : withoutEnergyCard(h, withoutEnergy, anchorDate),
      value.distillation.length === 0 ? null : distillationCard(h, value.distillation),
      value.unpricedCalls === undefined ? null : unpricedCard(h, value.unpricedCalls),
    );
};

export type EnergyViewOptions<M> = Readonly<{
  energy: AsyncResult.AsyncResult<EnergyExport, Failure>;
  filters: EnergyFilters;
  anchorDate: string;
  onKind: (value: string) => M;
  onLevel: (value: string) => M;
  onPurpose: (value: string) => M;
  onRetry: M;
}>;

/** The whole screen: the head, then loading, could not load, nothing yet, or the content. */
export const energyView = <M>(h: H<M>, options: EnergyViewOptions<M>) => {
  const { energy, filters } = options;
  const rows = AsyncResult.isSuccess(energy) ? energy.value.perDecision : [];
  return h.div.class("thread thread--wide").children(
    energyHead(h, {
      rows,
      filters,
      onKind: options.onKind,
      onLevel: options.onLevel,
      onPurpose: options.onPurpose,
    }),
    AsyncResult.match(energy, {
      onInitial: () => loadingEnergy(h),
      onFailure: () =>
        banner(h, {
          tone: "reject",
          icon: "alert",
          role: "alert",
          text: "Energy could not be loaded.",
          action: { label: "Try again", onPress: options.onRetry },
        }),
      onSuccess: ({ value }) =>
        isEmptyExport(value) ? noEnergy(h) : energyContent(h, value, filters, options.anchorDate),
    }),
  );
};
