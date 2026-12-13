/**
 * The drill screen's view functions (story 56, REQ-254, REQ-243, INV-9, INV-20, REQ-331, REQ-479), in the classes of
 * `kernel.css` and the regions of mockup 09 in order: the head with its chip and lede, then the five beats as an
 * ordered list numbered 1 to 5 (the seed, a version is signed, energy per decision, finance judges, the alarm). Then
 * the states: loading, could not load, no drill yet and a live database. Stateless: the page owns nothing but the query.
 *
 * The beats come from the export's rows alone. Nothing is computed but selection: which rows carry energy, which row's
 * version differs from the row before it, which rows hold the alarm. Every value is drawn as the export sent it, with
 * the mark of its label. No sum, mean, ratio or running total; counts of different kinds are never divided. Scaling a
 * value to pixels is not computing. An absent energy per decision reads "not reported", never 0.
 *
 * Story 56's follow-up (REQ-564 to REQ-568) adds what the mockup shows and the export now sends: decisions per day,
 * the running totals since the signing day, the overturned jobs with their deciding version, the count of settings
 * changes that needed a second operator, and, from the `evals` export, the look each signed version passed at and its
 * signer. Still left out (parked): the seed's breakdown; the sub-kind's share; the count at which the alarm fires.
 */
import type { TrustLabel } from "@kernel/domain/numbers";
import { AsyncResult } from "effect/reactivity";
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import type { Failure } from "../../api/failure.js";
import { AppRoute } from "../../routes.js";
import {
  basisOfAll,
  basisSuffix,
  countNumber,
  groupDigits,
  LabelledNumber,
  trustWords,
} from "../../ui/labelledNumber.js";
import { banner, icon as shellIcon } from "../../ui/shell.js";
import { type Column, legendOf, Table } from "../../ui/table.js";
import { workingDayText } from "../../ui/workingDay.js";
import { lineChart } from "../energy/view.js";
import { publicationOf } from "../evals/view.js";
import type { DrillEvalsValue, DrillRow, DrillValue } from "./queries.js";

type H<M> = Html.H<M>;

/** The database's mode, as the session sent it. */
export type Mode = "live" | "simulation";

// SMALL PIECES

const drillIcons = {
  check: ["M5 12.5l4.5 4.5L19 7.5"],
  lock: ["M5.5 11h13v9h-13z", "M8.5 11V8.2a3.5 3.5 0 017 0V11"],
} as const;

/** `svg.icon`, decorative: the drill's own drawings (the mockups' sprite), else the shell's. */
const icon = <M>(h: H<M>, name: keyof typeof drillIcons | "flag" | "alert") =>
  name === "flag" || name === "alert"
    ? shellIcon(h, name)
    : h.svg
        .class("icon")
        .attrs({ viewBox: "0 0 24 24", "aria-hidden": "true" })
        .children(drillIcons[name].map((d) => h.path.attr("d", d)));

const absent = <M>(h: H<M>, text: string) => h.span.class("none").children(text);

/** A version id cut to its head and tail, the whole id in its title. Formatting, not computing. */
const versionId = <M>(h: H<M>, id: string) =>
  h.span
    .class("id")
    .attr("title", id)
    .children(id.length > 13 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id);

/**
 * Metered money as a table cell: grouped digits (the column header names µUSD), its mark, its price list and its basis
 * in the title (story 101, REQ-594).
 */
const moneyCell = (money: NonNullable<DrillRow["energyPerDecision"]>) => ({
  text: groupDigits(money.microUsd),
  label: money.label,
  title: `${trustWords[money.label]}, price list ${money.priceListVersionId}${basisSuffix(money.basis)}`,
});

const dayColumn: Column = { key: "day", header: "Working day" };

// SELECTION — which rows a beat shows. No value is derived.

/** A row that says nothing: no energy, nothing judged, no counted error, no alarm, no demotion, no version. */
const isEmptyRow = (row: DrillRow): boolean =>
  row.energyPerDecision === undefined &&
  row.judged.value === 0 &&
  row.countedErrors.value === 0 &&
  !row.alarm &&
  row.demoted.length === 0 &&
  row.bundleVersionId === undefined;

/**
 * A working day still open with nothing recorded: not closed, no energy, nothing judged, no alarm. The export reaches
 * the record's last working day, so after the drill's last close it ends with the next, open day, whose only content is
 * the version carried over. Such rows at the end are not shown, so the last row is the last day the drill recorded.
 */
const isOpenAndEmpty = (row: DrillRow): boolean =>
  row.closeAttempt === undefined &&
  row.energyPerDecision === undefined &&
  row.judged.value === 0 &&
  row.countedErrors.value === 0 &&
  !row.alarm &&
  row.demoted.length === 0;

/** The rows shown: the export's, in its order, without the open and empty days at its end. Selection only. */
export const shownRows = (value: DrillValue): DrillValue => {
  let end = value.rows.length;
  while (end > 0 && isOpenAndEmpty(value.rows[end - 1] as DrillRow)) end--;
  return end === value.rows.length ? value : { ...value, rows: value.rows.slice(0, end) };
};

/** No drill has run: the export has no row, or every row says nothing. */
export const isNotStarted = (value: DrillValue): boolean => value.rows.every(isEmptyRow);

/** The rows whose version differs from the row before it: the days a version went live. */
export const signedRows = (rows: ReadonlyArray<DrillRow>): ReadonlyArray<DrillRow> =>
  rows.filter((row, at) => row.bundleVersionId !== undefined && row.bundleVersionId !== rows[at - 1]?.bundleVersionId);

/** The rows that hold the alarm. */
export const alarmRows = (rows: ReadonlyArray<DrillRow>): ReadonlyArray<DrillRow> => rows.filter((row) => row.alarm);

// THE HEAD

/** The chip: the day the alarm fired last, or the last day of the export with no demotion yet. */
const chip = <M>(h: H<M>, value: DrillValue, anchorDate: string) => {
  const fired = alarmRows(value.rows);
  const lastAlarm = fired[fired.length - 1];
  const last = value.rows[value.rows.length - 1];
  if (lastAlarm !== undefined) {
    return h.span
      .class("chip chip--plain")
      .attr("data-chip", "done")
      .children(`Completed on ${workingDayText(anchorDate, lastAlarm.workingDay)}`);
  }
  if (last === undefined) return null;
  return h.span
    .class("chip chip--plain")
    .attr("data-chip", "running")
    .children(`At ${workingDayText(anchorDate, last.workingDay)}, no demotion yet`);
};

/** `header.view-head`: the title, the chip once the drill has rows, the lede. */
export const drillHead = <M>(h: H<M>, chipView: View.Input<M>) =>
  h.header
    .class("view-head")
    .children(
      h.div
        .class("row")
        .attr("style", "inline-size:100%")
        .children(h.h1.class("view-title").children("Incident drill"), chipView),
      h.p
        .class("view-lede")
        .children(
          "A new student version goes live, energy per decision falls, and days later finance rejects receipts it accepted. This is that incident, replayed on synthetic receipts.",
        ),
    );

// THE BEATS

/** One `li.tl-step` of the timeline: its number, then its card(s). */
const step = <M>(h: H<M>, beat: number, tone: string | undefined, body: View.Input<M>) =>
  h.li
    .key(`beat-${beat}`)
    .class("tl-step")
    .attr("data-tone", tone)
    .attr("data-beat", String(beat))
    .children(
      h.div.class("tl-node").children(h.span.class("tl-num").children(String(beat))),
      h.div.class("tl-body").children(body),
    );

const cardHead = <M>(h: H<M>, title: View.Input<M>, time?: string) =>
  h.header.class("card-head").children(title, time === undefined ? null : h.span.class("card-time").children(time));

const title = <M>(h: H<M>, text: string) => h.h2.class("card-title").children(text);

/** Beat 1: day 0's judged sample and its counted errors, if the export holds day 0. */
const seedBeat = <M>(h: H<M>, rows: ReadonlyArray<DrillRow>, anchorDate: string) => {
  const seed = rows.find((row) => row.workingDay === 0);
  return h.article
    .class("card")
    .attr("data-card", "drill-seed")
    .children(
      cardHead(h, title(h, "The seed loads a judged history"), workingDayText(anchorDate, 0)),
      h.div
        .class("card-body")
        .children(
          seed === undefined
            ? h.p.class("small muted").children("The export holds no row for working day 0.")
            : h.dl
                .class("kv")
                .children(
                  h.dt.children("Judged acceptances"),
                  h.dd.children(LabelledNumber(h, { ...countNumber(seed.judged), word: true })),
                  h.dt.children("Counted errors"),
                  h.dd.children(LabelledNumber(h, { ...countNumber(seed.countedErrors), word: true })),
                ),
        ),
    );
};

/** The evals rows of a version that passed at a look: one per kind, as the evals export sent them. */
export const passedRows = (evals: DrillEvalsValue, version: string) =>
  evals.rows.filter((row) => row.bundleVersionId === version && row.look !== undefined);

/** A party as the evals export sends it: a user id, cut, or `bootstrap` for the seeded version. */
const actorView = <M>(h: H<M>, actor: string) =>
  actor === "bootstrap" ? h.span.class("id").children("bootstrap") : versionId(h, actor);

/**
 * What the evals export says of a signed version (REQ-568): who published it and on which working day (story 55's
 * `versions`), then each kind's look and signer; or why nothing is shown.
 */
const promotionOf = <M>(
  h: H<M>,
  evals: AsyncResult.AsyncResult<DrillEvalsValue, Failure> | undefined,
  version: string,
  anchorDate: string,
) => {
  if (evals === undefined || AsyncResult.isInitial(evals)) return null;
  if (!AsyncResult.isSuccess(evals)) {
    return h.p.class("small muted").children("The version's evidence could not be loaded from Evals.");
  }
  const passed = passedRows(evals.value, version);
  const publication = publicationOf(evals.value, version);
  return h.dl
    .class("kv")
    .attr("data-promotion", version)
    .children(
      h.dt.children("Published by"),
      h.dd
        .attr("data-publisher", version)
        .children(
          publication === undefined
            ? absent(h, "not listed on Evals")
            : [actorView(h, publication.publishedBy), `, ${workingDayText(anchorDate, publication.workingDay)}`],
        ),
      ...(passed.length === 0
        ? [h.dt.children("The gate"), h.dd.children(absent(h, "Evals lists no look this version passed"))]
        : []),
      passed.flatMap((row) => [
        h.dt.key(`kind-${row.kind}`).children(row.kind),
        h.dd
          .key(`look-${row.kind}`)
          .children(
            "passed the gate at the look of ",
            LabelledNumber(h, { ...countNumber(row.look ?? row.judged), word: true }),
            row.gate === undefined
              ? null
              : [
                  " judged acceptances, ",
                  LabelledNumber(h, { ...countNumber(row.gate.countedErrors), word: true }),
                  " counted errors",
                ],
            "; signed by ",
            row.signer === undefined ? absent(h, "no signer") : actorView(h, row.signer),
          ),
      ]),
    );
};

/** Beat 2: each day a version went live, with its look and signer from Evals, or that none has been signed. */
const versionBeat = <M>(
  h: H<M>,
  rows: ReadonlyArray<DrillRow>,
  anchorDate: string,
  evals: AsyncResult.AsyncResult<DrillEvalsValue, Failure> | undefined,
) => {
  const signed = signedRows(rows);
  return h.article
    .class("card")
    .attr("data-card", "drill-gate")
    .attr("data-tone", signed.length === 0 ? undefined : "accept")
    .children(
      cardHead(
        h,
        signed.length === 0
          ? title(h, "A version is signed")
          : h.span.class("status").children(icon(h, "check"), "A version is signed"),
      ),
      h.div
        .class("card-body")
        .children(
          signed.length === 0
            ? h.p.class("small muted").children("No version has been signed yet.")
            : h.ul
                .class("stack")
                .children(
                  signed.map((row) =>
                    h.li
                      .key(String(row.workingDay))
                      .children(
                        h.p.children(
                          "version ",
                          versionId(h, row.bundleVersionId ?? ""),
                          ` live from ${workingDayText(anchorDate, row.workingDay)}`,
                        ),
                        promotionOf(h, evals, row.bundleVersionId ?? "", anchorDate),
                      ),
                  ),
                ),
        ),
    );
};

/**
 * The legend of a money column: each label once, naming its price lists and the basis of the money sent with that
 * label (story 101, REQ-594), in story 63's words.
 */
const moneyLegend = (rows: ReadonlyArray<DrillRow>) => {
  const sums = rows.flatMap((row) => (row.energyPerDecision === undefined ? [] : [row.energyPerDecision]));
  return legendOf(sums.map((money) => money.label)).map(({ label }) => {
    const withLabel = sums.filter((money) => money.label === label);
    const lists = [...new Set(withLabel.map((money) => money.priceListVersionId))];
    const basis = basisSuffix(basisOfAll(withLabel.map((money) => money.basis)));
    return {
      label,
      words: `${trustWords[label]}, price ${lists.length === 1 ? "list" : "lists"} ${lists.join(", ")}${basis}`,
    };
  });
};

/** Beat 3: energy per decision by working day, a line over the days that carry it, and the table of every day. */
const energyBeat = <M>(h: H<M>, rows: ReadonlyArray<DrillRow>, anchorDate: string) => {
  const priced = rows.flatMap((row) =>
    row.energyPerDecision === undefined ? [] : [{ workingDay: row.workingDay, value: row.energyPerDecision.microUsd }],
  );
  return h.article
    .class("card")
    .attr("data-card", "drill-energy")
    .children(
      cardHead(h, title(h, "Energy per decision")),
      h.div.class("card-body").children(
        priced.length === 0
          ? h.p.class("small muted").children("No working day of the drill reports energy per decision yet.")
          : h.figure
              .class("figure")
              .children(
                lineChart(h, { label: "Energy per decision by working day, micro-USD", unit: "µUSD", points: priced }),
                h.figcaption
                  .class("figure-cap")
                  .children(
                    "Energy per decision, in µUSD, on the days that report it. The numbers are in the table below.",
                  ),
              ),
        ...Table(h, {
          caption: "Energy per decision by working day",
          columns: [
            dayColumn,
            { key: "decisions", header: "Decisions", numeric: true },
            { key: "energy", header: "Energy per decision, µUSD", numeric: true },
            { key: "version", header: "Version live" },
          ],
          rows,
          rowKey: (row) => String(row.workingDay),
          cell: (row, column): View.Input<M> => {
            switch (column.key) {
              case "day":
                return workingDayText(anchorDate, row.workingDay);
              case "decisions":
                return row.decisions === undefined
                  ? absent(h, "not reported")
                  : LabelledNumber(h, countNumber(row.decisions));
              case "energy":
                return row.energyPerDecision === undefined
                  ? absent(h, "not reported")
                  : LabelledNumber(h, moneyCell(row.energyPerDecision));
              default:
                return row.bundleVersionId === undefined ? absent(h, "none") : versionId(h, row.bundleVersionId);
            }
          },
          legend: [
            ...legendOf(rows.flatMap((row) => (row.decisions === undefined ? [] : [row.decisions.label]))),
            ...moneyLegend(rows),
          ],
        }),
      ),
    );
};

const BAR_WIDTH = 880;
const BAR_HEIGHT = 200;
const BAR_LEFT = 56;
const BAR_RIGHT = 864;
const BAR_TOP = 24;
const BAR_BOTTOM = 170;

/**
 * `svg.spark` of each day's counted errors as a bar, the largest sent count at the top. Only scaling: no value is
 * derived. The numbers are in the table beside it.
 */
export const errorBars = <M>(h: H<M>, rows: ReadonlyArray<DrillRow>, anchorDate: string) => {
  const largest = rows.reduce((top, row) => Math.max(top, row.countedErrors.value), 0);
  const slot = (BAR_RIGHT - BAR_LEFT) / Math.max(rows.length, 1);
  const width = Math.max(2, slot * 0.6);
  const yOf = (value: number) => (largest === 0 ? BAR_BOTTOM : BAR_BOTTOM - (value / largest) * (BAR_BOTTOM - BAR_TOP));
  const at = (n: number) => n.toFixed(1);
  const said = rows
    .map((row) => `${workingDayText(anchorDate, row.workingDay)}: ${groupDigits(row.countedErrors.value)}`)
    .join("; ");
  return h.svg
    .class("spark")
    .attrs({
      viewBox: `0 0 ${BAR_WIDTH} ${BAR_HEIGHT}`,
      role: "img",
      "aria-label": `Counted errors by working day: ${said}.`,
    })
    .children(
      h.line
        .class("axis")
        .attrs({ x1: String(BAR_LEFT), y1: String(BAR_BOTTOM), x2: String(BAR_RIGHT), y2: String(BAR_BOTTOM) }),
      h.svgText.attrs({ x: String(BAR_LEFT - 6), y: at(BAR_BOTTOM + 3.5), "text-anchor": "end" }).children("0"),
      largest === 0
        ? null
        : [
            h.line
              .class("grid")
              .attrs({ x1: String(BAR_LEFT), y1: String(BAR_TOP), x2: String(BAR_RIGHT), y2: String(BAR_TOP) }),
            h.svgText
              .attrs({ x: String(BAR_LEFT - 6), y: at(BAR_TOP + 3.5), "text-anchor": "end" })
              .children(groupDigits(largest)),
          ],
      h.svgText.attrs({ x: String(BAR_LEFT - 6), y: String(BAR_HEIGHT - 8), "text-anchor": "end" }).children("day"),
      rows.flatMap((row, i) => {
        const x = BAR_LEFT + slot * i + (slot - width) / 2;
        const y = yOf(row.countedErrors.value);
        return [
          // A day with no counted error draws no bar. The bar is filled: `.dot` is an outlined circle's style.
          row.countedErrors.value === 0
            ? null
            : h.rect
                .key(`bar-${row.workingDay}`)
                .class("dot")
                .attr("style", "fill: var(--chart-3)")
                .attrs({ x: at(x), y: at(y), width: at(width), height: at(BAR_BOTTOM - y) }),
          rows.length <= 16 || i === 0 || i === rows.length - 1
            ? h.svgText
                .key(`day-${row.workingDay}`)
                .attrs({ x: at(x + width / 2), y: String(BAR_HEIGHT - 8), "text-anchor": "middle" })
                .children(String(row.workingDay))
            : null,
        ];
      }),
    );
};

/** Beat 4: finance's judged sample and its counted errors by working day, the alarm, the demotions, the close. */
const verdictsBeat = <M>(h: H<M>, rows: ReadonlyArray<DrillRow>, anchorDate: string) =>
  h.article
    .class("card")
    .attr("data-card", "drill-verdicts")
    .children(
      cardHead(h, title(h, "Finance judges")),
      h.div.class("card-body").children(
        h.figure
          .class("figure")
          .children(
            errorBars(h, rows, anchorDate),
            h.figcaption
              .class("figure-cap")
              .children(
                "Counted errors in finance's judged sample, by working day. The numbers are in the table below.",
              ),
          ),
        ...Table(h, {
          caption: "Finance's judged sample by working day",
          columns: [
            dayColumn,
            { key: "judged", header: "Judged", numeric: true },
            { key: "errors", header: "Counted errors", numeric: true },
            { key: "judgedSince", header: "Judged since signing", numeric: true },
            { key: "errorsSince", header: "Counted errors since signing", numeric: true },
            { key: "alarm", header: "Alarm" },
            { key: "demoted", header: "Demoted kinds" },
            { key: "close", header: "Close attempt", numeric: true },
          ],
          rows,
          rowKey: (row) => String(row.workingDay),
          cell: (row, column): View.Input<M> => {
            switch (column.key) {
              case "day":
                return workingDayText(anchorDate, row.workingDay);
              case "judged":
                return LabelledNumber(h, countNumber(row.judged));
              case "errors":
                return LabelledNumber(h, countNumber(row.countedErrors));
              case "judgedSince":
                return row.sinceSigning === undefined
                  ? absent(h, "no version signed")
                  : LabelledNumber(h, countNumber(row.sinceSigning.judged));
              case "errorsSince":
                return row.sinceSigning === undefined
                  ? absent(h, "no version signed")
                  : LabelledNumber(h, countNumber(row.sinceSigning.countedErrors));
              case "alarm":
                return row.alarm
                  ? h.span.class("chip").attr("data-tone", "reject").children("fired")
                  : absent(h, "not fired");
              case "demoted":
                return row.demoted.length === 0 ? absent(h, "none") : row.demoted.join(", ");
              default:
                return row.closeAttempt === undefined
                  ? absent(h, "not closed")
                  : LabelledNumber(h, countNumber(row.closeAttempt));
            }
          },
          legend: legendOf(
            rows.flatMap(
              (row): ReadonlyArray<TrustLabel> => [
                row.judged.label,
                row.countedErrors.label,
                ...(row.closeAttempt === undefined ? [] : [row.closeAttempt.label]),
                ...(row.sinceSigning === undefined
                  ? []
                  : [row.sinceSigning.judged.label, row.sinceSigning.countedErrors.label]),
              ],
            ),
          ),
        }),
      ),
    );

/** Beat 5: each day the alarm fired, with the kinds the kernel demoted at its close; or the quiet card. */
/** A job id cut to its head and tail, linked to its run trace. */
const jobLink = <M>(h: H<M>, jobId: string) =>
  h.a
    .class("id")
    .attr("href", AppRoute.ConsoleTraceJob.href({ params: { jobId } }))
    .attr("title", jobId)
    .children(`${jobId.slice(0, 8)}…${jobId.slice(-4)}`);

/**
 * The two answers to the first questions of an incident (REQ-566, REQ-567): which version decided the overturned
 * receipts, each job with its version as sent; and the count of settings changes that needed a second operator.
 */
export const incidentChecks = <M>(h: H<M>, value: DrillValue, anchorDate: string) => {
  const overturned = value.overturned ?? [];
  const versions = [
    ...new Set(overturned.flatMap((job) => (job.bundleVersionId === undefined ? [] : [job.bundleVersionId]))),
  ];
  const changes = value.secondOperatorChanges;
  return [
    h.div.class("checks").children(
      h.div
        .class("check")
        .attr("data-tone", "neutral")
        .attr("data-check", "overturned")
        .children(
          icon(h, "check"),
          h.span.children("Which version decided the overturned receipts."),
          overturned.length === 0
            ? absent(h, "no receipt overturned")
            : versions.length === 0
              ? absent(h, "no version named")
              : h.span.children(
                  versions.flatMap((version, at) =>
                    at === 0 ? [versionId(h, version)] : [", ", versionId(h, version)],
                  ),
                ),
        ),
      h.div
        .class("check")
        .attr("data-tone", "neutral")
        .attr("data-check", "settings")
        .children(
          icon(h, "check"),
          h.span.children(
            "Settings changes that needed a second operator. ",
            h.a.attr("href", AppRoute.print(AppRoute.ConsoleSettings())).children("See the change log"),
          ),
          changes === undefined
            ? absent(h, "not reported")
            : LabelledNumber(h, { ...countNumber(changes), word: true }),
        ),
    ),
    ...(overturned.length === 0
      ? []
      : Table(h, {
          caption: "The overturned receipts and the version that decided each",
          columns: [{ key: "job", header: "Job" }, dayColumn, { key: "version", header: "Decided by version" }],
          rows: overturned,
          rowKey: (job) => job.jobId,
          cell: (job, column): View.Input<M> => {
            switch (column.key) {
              case "job":
                return jobLink(h, job.jobId);
              case "day":
                return workingDayText(anchorDate, job.workingDay);
              default:
                return job.bundleVersionId === undefined ? absent(h, "none") : versionId(h, job.bundleVersionId);
            }
          },
          legend: [],
        })),
  ];
};

const alarmBeat = <M>(h: H<M>, value: DrillValue, anchorDate: string): View.Input<M> => {
  const rows = value.rows;
  const fired = alarmRows(rows);
  if (fired.length === 0) {
    return h.article
      .class("card card--quiet")
      .attr("data-card", "drill-alarm")
      .children(
        cardHead(h, title(h, "The alarm")),
        h.div.class("card-body").children(h.p.class("small muted").children("The alarm has not fired.")),
      );
  }
  return fired.map((row, at) =>
    h.article
      .key(`alarm-${row.workingDay}`)
      .class("card")
      .attr("data-card", "drill-alarm")
      .attr("data-tone", "reject")
      .children(
        cardHead(
          h,
          h.span.class("status").children(icon(h, "alert"), "The alarm fires and the kernel demotes the kind"),
          `day close of ${workingDayText(anchorDate, row.workingDay)}`,
        ),
        h.div.class("card-body").children(
          h.dl
            .class("kv")
            .children(
              h.dt.children("Demoted"),
              h.dd.children(row.demoted.length === 0 ? absent(h, "none") : row.demoted.join(", ")),
              h.dt.children("Close attempt"),
              h.dd.children(
                row.closeAttempt === undefined
                  ? absent(h, "not closed")
                  : LabelledNumber(h, { ...countNumber(row.closeAttempt), word: true }),
              ),
              h.dt.children("Version live"),
              h.dd.children(row.bundleVersionId === undefined ? absent(h, "none") : versionId(h, row.bundleVersionId)),
            ),
          h.p
            .class("small")
            .children(
              h.a
                .attr("href", AppRoute.print(AppRoute.ConsoleEvals()))
                .children("See the ladder and the alarm on Evals"),
              " · ",
              h.a
                .attr("href", AppRoute.print(AppRoute.ConsoleSettings()))
                .children("See the change log on Agents' settings"),
            ),
          // The incident's two questions are answered once, under the last alarm.
          at === fired.length - 1 ? incidentChecks(h, value, anchorDate) : null,
        ),
      ),
  );
};

/** The five beats, in order. */
export const beats = <M>(
  h: H<M>,
  value: DrillValue,
  anchorDate: string,
  evals?: AsyncResult.AsyncResult<DrillEvalsValue, Failure>,
) => {
  const rows = value.rows;
  const signed = signedRows(rows).length > 0;
  const fired = alarmRows(rows).length > 0;
  return h.ol
    .class("timeline")
    .attr("aria-label", "The drill's five beats, in order")
    .children(
      step(h, 1, undefined, seedBeat(h, rows, anchorDate)),
      step(h, 2, signed ? "accept" : undefined, versionBeat(h, rows, anchorDate, evals)),
      step(h, 3, undefined, energyBeat(h, rows, anchorDate)),
      step(h, 4, undefined, verdictsBeat(h, rows, anchorDate)),
      step(h, 5, fired ? "reject" : undefined, alarmBeat(h, value, anchorDate)),
    );
};

// STATES

/** The five beats are fixed, so the skeleton keeps their numbers. */
export const loadingDrill = <M>(h: H<M>) =>
  h.ol
    .class("timeline")
    .attr("aria-busy", "true")
    .attr("aria-label", "Loading the drill")
    .children(
      [1, 2, 3, 4, 5].map((beat) =>
        step(
          h,
          beat,
          undefined,
          h.div
            .class("card")
            .children(
              h.div
                .class("card-body")
                .children(
                  h.span.class("skeleton").attr("data-w", "35"),
                  beat === 3 || beat === 4 ? h.span.class("skeleton").attr("style", "block-size:8rem") : null,
                  h.span.class("skeleton").attr("data-w", "70"),
                ),
            ),
        ),
      ),
    );

/** A simulation database with no drill. It starts from the command line only. */
export const notStarted = <M>(h: H<M>) =>
  h.div
    .class("empty")
    .attr("data-empty", "not-started")
    .children(
      icon(h, "flag"),
      h.h2.children("No drill has run on this database"),
      h.p.children("Start one from the command line: ", h.span.class("id").children("just drill")),
    );

/** A live database: the drill needs a simulation one. */
export const liveDatabase = <M>(h: H<M>) =>
  h.div
    .class("empty")
    .attr("data-empty", "live-db")
    .children(
      icon(h, "lock"),
      h.h2.children("The drill needs a simulation database"),
      h.p.children("This database is live."),
    );

export type DrillViewOptions<M> = Readonly<{
  /** Undefined on a live database: nothing is read. */
  drill: AsyncResult.AsyncResult<DrillValue, Failure> | undefined;
  /** The evals export, for beat 2 (REQ-568). Undefined on a live database. */
  evals?: AsyncResult.AsyncResult<DrillEvalsValue, Failure> | undefined;
  mode: Mode;
  anchorDate: string;
  onRetry: M;
}>;

/** The whole screen: the head, then a live database, loading, could not load, no drill yet, or the five beats. */
export const drillView = <M>(h: H<M>, options: DrillViewOptions<M>) => {
  const { anchorDate } = options;
  if (options.mode === "live" || options.drill === undefined) {
    return h.div.class("thread thread--wide").children(drillHead(h, null), liveDatabase(h));
  }
  const drill = AsyncResult.map(options.drill, shownRows);
  const started = AsyncResult.isSuccess(drill) && !isNotStarted(drill.value);
  return h.div.class("thread thread--wide").children(
    drillHead(h, started && AsyncResult.isSuccess(drill) ? chip(h, drill.value, anchorDate) : null),
    AsyncResult.match(drill, {
      onInitial: () => loadingDrill(h),
      onFailure: () =>
        banner(h, {
          tone: "reject",
          icon: "alert",
          role: "alert",
          text: "The drill could not be loaded.",
          action: { label: "Try again", onPress: options.onRetry },
        }),
      onSuccess: ({ value }) => (isNotStarted(value) ? notStarted(h) : beats(h, value, anchorDate, options.evals)),
    }),
  );
};
