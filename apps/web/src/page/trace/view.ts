/**
 * The run trace's view functions (story 33, REQ-243, REQ-246, REQ-346, AD-20), in the classes of `kernel.css` and the
 * regions of mockup 03 in order: rail, header, walk card (story 107, drawn by `walkView.ts`), summary card, timeline.
 * Stateless: the page owns every state and passes it in.
 *
 * Every value is drawn as the export sent it. A metered number wears the trust mark of the label it came with, and a
 * table with marks has a legend under it. Nothing is summed, counted or timed here: the energy card draws the parts
 * the export sent, and a part it did not send is left out, never shown as zero. Formatting digits, a decimal comma
 * and a UTC time is not computing.
 *
 * What the export does not carry (user names, a run's proposal and confidence, the triggers that did not fire, a
 * call's time) has its place, drawn as absent: a muted line or a `.none` cell. Each such piece is one small function
 * over an optional value.
 */
import type { CallFailure, PricedSum, TraceEnergy, TraceSummary } from "@kernel/domain/messages/out/exports/trace";
import type { LabelledCount, Money, MoneyBasis, TrustLabel } from "@kernel/domain/numbers";
import type { ModelReference } from "@kernel/domain/vocabulary";
import { DateTime, Option } from "effect";
import { AsyncResult } from "effect/reactivity";
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Button } from "effect/ui/kit";
import type { Failure } from "../../api/failure.js";
import { AppRoute } from "../../routes.js";
import {
  basisOfAll,
  basisSuffix,
  groupDigits,
  LabelledNumber,
  type LabelledNumberOptions,
  moneyNumber,
  tokenNumber,
  trustWords,
} from "../../ui/labelledNumber.js";
import { banner, type Icon as ShellIcon, icon as shellIcon, type Tone } from "../../ui/shell.js";
import { type Column, type LegendEntry, legendOf, Table } from "../../ui/table.js";
import { workingDayText } from "../../ui/workingDay.js";
import type { JobsExport, JobsRow, TraceEntry, TraceExport, TraceFailure } from "./queries.js";
import {
  type CallRow,
  callsOf,
  cardsOf,
  decimalText,
  entryOf,
  failureWords,
  levelOf,
  modelWords,
  nameWords,
  outcomeTone,
  outcomeWords,
  shortId,
  stepWords,
  type TraceCard,
  titleOf,
  toneOf,
  triggerWords,
} from "./timeline.js";

type H<M> = Html.H<M>;

/** A flat list of children: what a body part returns, so the card spreads it in. */
type Kids<M> = View.Children<M, never>;

/** The rail lists this many of the newest jobs. */
export const RAIL_SIZE = 50;

/** Said wherever a piece has its place but the export does not carry it. */
export const ABSENT = "not in the trace export";

// SMALL PIECES

const traceIcons = {
  check: ["M5 12.5l4.5 4.5L19 7.5"],
  x: ["M6.5 6.5l11 11M17.5 6.5l-11 11"],
  up: ["M12 19V6M6.5 11.5L12 6l5.5 5.5"],
  person: ["M15.5 8a3.5 3.5 0 1 1-7 0a3.5 3.5 0 1 1 7 0z", "M5 20c.8-3.6 3.6-5.5 7-5.5s6.2 1.9 7 5.5"],
  stop: ["M7.5 7.5h9v9h-9z"],
} as const;
export type TraceIcon = keyof typeof traceIcons;

/** `svg.icon` of the trace's own drawings (the mockups' sprite), decorative. */
export const icon = <M>(h: H<M>, name: TraceIcon | ShellIcon) =>
  name in traceIcons
    ? h.svg
        .class("icon")
        .attrs({ viewBox: "0 0 24 24", "aria-hidden": "true" })
        .children(traceIcons[name as TraceIcon].map((d) => h.path.attr("d", d)))
    : shellIcon(h, name as ShellIcon);

const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const two = (n: number) => String(n).padStart(2, "0");

/** `13 Dec 2026, 01:04:57 UTC`. */
export const utcText = (at: DateTime.Utc): string => {
  const d = DateTime.toDateUtc(at);
  return `${d.getUTCDate()} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())} UTC`;
};

/** `13 Dec, 01:04 UTC`, for the rail. */
export const utcShortText = (at: DateTime.Utc): string => {
  const d = DateTime.toDateUtc(at);
  return `${d.getUTCDate()} ${months[d.getUTCMonth()]}, ${two(d.getUTCHours())}:${two(d.getUTCMinutes())} UTC`;
};

/** An id cut for reading, the whole id in its `title`. */
export const idView = <M>(h: H<M>, id: string) => h.span.class("id").attr("title", id).children(shortId(id));

/** A muted line for a piece the export does not carry. */
const absentLine = <M>(h: H<M>, text: string) => h.p.class("small muted").attr("data-absent", "").children(text);

const capital = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

/** A score or threshold: the decimal as sent, with its mark and the label's word. */
export const scoreNumber = <M>(h: H<M>, score: { readonly value: number; readonly label: TrustLabel }) =>
  LabelledNumber(h, { text: decimalText(score.value), label: score.label });

/** Metered money with its price list and, after it, its basis in the title (story 101, REQ-594). */
const moneyWithBasis = (money: Money): LabelledNumberOptions => {
  const number = moneyNumber(money);
  return { ...number, title: `${number.title ?? ""}${basisSuffix(money.basis)}` };
};

/**
 * A metered amount of money in a table cell: digits only, the unit in the column head, the price list and the basis in
 * the title.
 */
export const moneyCell = <M>(h: H<M>, money: Money) =>
  LabelledNumber(h, { ...moneyWithBasis(money), text: groupDigits(money.microUsd) });

/** The basis a converted legend entry names: that of the converted money it stands for, in story 63's words. */
export const convertedBasis = (moneys: ReadonlyArray<Money | undefined>): MoneyBasis | undefined =>
  basisOfAll(moneys.flatMap((money) => (money?.label === "converted" ? [money.basis] : [])));

/** The legend's words for a label; a converted one names the price list it was priced from, then its basis. */
export const legendFor = (
  labels: ReadonlyArray<TrustLabel>,
  priceList: string | undefined,
  basis?: MoneyBasis,
): ReadonlyArray<LegendEntry> =>
  legendOf(labels).map(({ label }) =>
    label === "converted" && priceList !== undefined
      ? { label, words: `converted, price list ${shortId(priceList)}${basisSuffix(basis)}` }
      : { label, words: trustWords[label] },
  );

const kv = <M>(h: H<M>, rows: ReadonlyArray<readonly [string, View.Input<M>]>) =>
  h.dl
    .class("kv")
    .children(
      rows.flatMap(([term, value]) => [h.dt.key(`t-${term}`).children(term), h.dd.key(`d-${term}`).children(value)]),
    );

const checkRow = <M>(
  h: H<M>,
  key: string,
  options: Readonly<{
    tone: Tone | undefined;
    icon: TraceIcon | ShellIcon | undefined;
    text: View.Input<M>;
    end: View.Input<M>;
  }>,
) =>
  h.div
    .key(key)
    .class("check")
    .attr("data-tone", options.tone)
    .children(
      options.icon === undefined ? h.span.attr("aria-hidden", "true") : icon(h, options.icon),
      h.span.children(options.text),
      h.span.children(options.end),
    );

const passIcon = (passed: boolean | undefined): TraceIcon => (passed === false ? "x" : "check");
const passTone = (passed: boolean | undefined): Tone | undefined =>
  passed === undefined ? undefined : passed ? "accept" : "reject";

export const levelMark = <M>(h: H<M>, level: string, text: string) =>
  h.span.class("level").attr("data-level", level).children(text);

// RAIL

const statusChip = <M>(h: H<M>, row: JobsRow) => {
  if (row.status === "decided" && row.decision !== undefined) {
    return h.span
      .class("chip")
      .attr("data-tone", outcomeTone(row.decision.outcome))
      .children(capital(outcomeWords(row.decision.outcome)));
  }
  if (row.status === "handed-off") return h.span.class("chip").attr("data-tone", "person").children("With a person");
  return h.span.class("chip").attr("data-tone", "pending").children("Open");
};

export type RailOptions<M> = Readonly<{
  jobs: AsyncResult.AsyncResult<JobsExport, Failure>;
  current: string | undefined;
  find: string;
  onFindInput: (value: string) => M;
  onFindSubmit: M;
  onRetry: M;
  /** Follow new jobs (story 107): on, each new job opens as it arrives. */
  follow: boolean;
  onToggleFollow: M;
  /** A job picked by hand from the list: it turns follow off. */
  onPick: M;
}>;

/** `button.follow[role=switch]`: Follow new jobs, at the top of the rail (story 107, REQ-641). */
export const followSwitch = <M>(h: H<M>, on: boolean, onToggle: M) =>
  h.button
    .class("follow")
    .attrs({ type: "button", role: "switch", "aria-checked": on ? "true" : "false" })
    .on("click", onToggle)
    .children(
      h.span.class("follow-track").attr("aria-hidden", "true"),
      h.span.children("Follow new jobs", h.small.children("Each new job opens as it arrives")),
    );

/**
 * `aside.rail`: the field to open a job by its id and the follow switch, then the newest jobs of the `jobs` export,
 * newest first.
 */
export const rail = <M>(h: H<M>, options: RailOptions<M>) =>
  h.aside
    .class("rail")
    .attr("aria-label", "Jobs")
    .children(
      h.div.class("rail-head").children(
        h.form
          .attr("role", "search")
          .attr("novalidate", "")
          .on("submit", options.onFindSubmit)
          .children(
            h.label.class("sr").attr("for", "job-find").children("Find a job by its id"),
            h.input
              .class("input")
              .attrs({
                id: "job-find",
                type: "search",
                placeholder: "Find a job by its id",
                autocomplete: "off",
                spellcheck: "false",
              })
              .value(options.find)
              .on("input", ({ value }) => options.onFindInput(value)),
          ),
        followSwitch(h, options.follow, options.onToggleFollow),
      ),
      AsyncResult.match(options.jobs, {
        onInitial: () =>
          h.div
            .attr("aria-busy", "true")
            .attr("aria-label", "Loading the jobs")
            .children(
              [90, 70, 90].map((w, i) =>
                h.div
                  .key(String(i))
                  .class("rail-item")
                  .children(h.span.class("skeleton").attr("data-w", String(w))),
              ),
            ),
        onFailure: () =>
          h.div
            .class("rail-item")
            .attr("role", "alert")
            .children(
              h.span.children("The list of jobs could not be loaded."),
              Button(h, { props: { type: "button" }, onPress: options.onRetry })
                .class("btn btn--secondary")
                .children("Try again"),
            ),
        onSuccess: ({ value }) =>
          value.rows.length === 0
            ? h.p.class("rail-item muted").children("No job yet. A job appears here once a receipt is sent.")
            : h.nav.attr("aria-label", "Newest jobs").children(
                value.rows
                  .slice(-RAIL_SIZE)
                  .reverse()
                  .map((row) =>
                    h.a
                      .key(row.jobId)
                      .class("rail-item")
                      .attr("href", AppRoute.ConsoleTraceJob.href({ params: { jobId: row.jobId } }))
                      .attr("aria-current", row.jobId === options.current ? "true" : undefined)
                      .on("click", options.onPick)
                      .children(
                        idView(h, row.jobId),
                        statusChip(h, row),
                        h.span.class("muted").children(utcShortText(row.at)),
                      ),
                  ),
              ),
      }),
    );

// STATES

/** No job chosen. */
export const noJob = <M>(h: H<M>) =>
  h.div
    .class("empty")
    .children(
      icon(h, "search"),
      h.h2.children("Choose a job"),
      h.p.children(
        "Pick a job from the list, or paste its id. The trace shows every record event of that job in order.",
      ),
    );

/** No job has the id, or it is not an id at all. */
export const notFound = <M>(h: H<M>, jobId: string) =>
  h.div
    .class("empty")
    .children(
      icon(h, "search"),
      h.h2.children("No job has this id"),
      h.p.children(
        h.span.class("id").children(jobId),
        " is not in the record. Check the id, or pick a job from the list.",
      ),
    );

/** Skeleton cards in the shape of the trace. */
export const loadingTrace = <M>(h: H<M>) =>
  h.div
    .class("stack")
    .attr("aria-busy", "true")
    .attr("aria-label", "Loading the trace")
    .children(
      h.span.class("skeleton").attr("data-w", "35"),
      h.div
        .class("card")
        .children(
          h.div
            .class("card-body")
            .children(h.span.class("skeleton").attr("data-w", "90"), h.span.class("skeleton").attr("data-w", "70")),
        ),
      h.div
        .class("card")
        .children(
          h.div
            .class("card-body")
            .children(
              h.span.class("skeleton").attr("data-w", "20"),
              h.span.class("skeleton").attr("data-w", "90"),
              h.span.class("skeleton").attr("data-w", "50"),
            ),
        ),
      h.div
        .class("card")
        .children(
          h.div
            .class("card-body")
            .children(h.span.class("skeleton").attr("data-w", "20"), h.span.class("skeleton").attr("data-w", "70")),
        ),
    );

/** The server could not be read: a reject banner with "Try again". */
export const couldNotLoad = <M>(h: H<M>, onRetry: M) =>
  banner(h, {
    tone: "reject",
    icon: "alert",
    role: "alert",
    text: "The trace could not be loaded.",
    action: { label: "Try again", onPress: onRetry },
  });

// HEADER, SUMMARY

/** The job's exit as the trace sent it: the decision, a hand-off, or none yet. */
const exitOf = (entries: ReadonlyArray<TraceEntry>) =>
  [...entries].reverse().find((entry) => entry.event === "DecisionIssued" || entry.event === "HandedOff");

const exitChip = <M>(h: H<M>, entries: ReadonlyArray<TraceEntry>) => {
  const exit = exitOf(entries);
  if (exit === undefined) return h.span.class("chip").attr("data-tone", "pending").children("No exit yet");
  if (exit.event === "HandedOff") return h.span.class("chip").attr("data-tone", "person").children("With a person");
  return exit.outcome === undefined
    ? h.span.class("chip").children("Decided")
    : h.span
        .class("chip")
        .attr("data-tone", outcomeTone(exit.outcome))
        .children(capital(outcomeWords(exit.outcome)));
};

const exitWords = (entries: ReadonlyArray<TraceEntry>): string => {
  const exit = exitOf(entries);
  if (exit === undefined) return "No exit yet";
  if (exit.event === "HandedOff") return "Handed off to a person";
  return exit.outcome === undefined ? "Decided, provisional" : `${capital(outcomeWords(exit.outcome))}, provisional`;
};

/** `header.view-head`: the job's id and its exit. */
export const traceHeader = <M>(h: H<M>, trace: TraceExport) =>
  h.header
    .class("view-head")
    .children(h.h1.class("view-title").children("Job ", idView(h, trace.jobId)), exitChip(h, trace.entries));

/** The job's energy for the summary: the total the export sent, or why there is none. */
const energySummary = <M>(h: H<M>, energy: TraceEnergy | undefined): View.Input<M> =>
  energy === undefined
    ? h.span.class("muted").children(ABSENT)
    : energy.total === undefined
      ? h.span.class("muted").children("no priced call")
      : LabelledNumber(h, moneyWithBasis(energy.total.money));

/** What `JobReceived`, `KindDerived` and `LevelChosen` say of the job, from the export's summary. */
const summaryRows = <M>(
  h: H<M>,
  summary: TraceSummary | undefined,
): ReadonlyArray<readonly [string, View.Input<M>]> => {
  const absent = h.span.class("muted").children(ABSENT);
  if (summary === undefined) {
    return [
      ["Submitter", absent],
      ["Policy", absent],
      ["Kind", absent],
      ["Bundle version", absent],
    ];
  }
  return [
    ["Submitter", idView(h, summary.submitter)],
    ["Policy", h.span.children("version ", idView(h, summary.policyVersionId))],
    ["Kind", summary.kind ?? h.span.class("muted").children("none derived")],
    [
      "Bundle version",
      summary.bundleVersionId === undefined
        ? h.span.class("muted").children("none chosen")
        : idView(h, summary.bundleVersionId),
    ],
  ];
};

/** The summary card: received, working day, submitter, policy, kind, bundle version, outcome, energy. */
export const summaryCard = <M>(h: H<M>, trace: TraceExport, anchorDate: string) => {
  const received = trace.entries.find((entry) => entry.event === "JobReceived") ?? trace.entries[0];
  const exit = exitOf(trace.entries);
  return h.article
    .class("card")
    .attr("data-card", "job-summary")
    .attr(
      "data-tone",
      exit === undefined ? undefined : exit.event === "HandedOff" ? "person" : outcomeTone(exit.outcome),
    )
    .children(
      h.div
        .class("card-body cols")
        .children(
          kv(h, [
            ["Received", received === undefined ? "" : utcText(received.at)],
            ["Working day", received === undefined ? "" : workingDayText(anchorDate, received.workingDay)],
            ...summaryRows(h, trace.summary).slice(0, 2),
          ]),
          kv(h, [
            ...summaryRows(h, trace.summary).slice(2),
            ["Outcome", exitWords(trace.entries)],
            ["Energy", energySummary(h, trace.energy)],
          ]),
        ),
    );
};

// CALLS

const callColumns: ReadonlyArray<Column> = [
  { key: "call", header: "Call" },
  { key: "model", header: "Model" },
  { key: "purpose", header: "Purpose" },
  { key: "in", header: "Tokens in", numeric: true },
  { key: "out", header: "Tokens out", numeric: true },
  { key: "cost", header: "Cost, µUSD", numeric: true },
  { key: "time", header: "Time", numeric: true },
];

/** A failed call's tag, never the provider's text (AD-18). */
export const failureChip = <M>(h: H<M>, failed: boolean, failure: CallFailure | undefined) =>
  failed
    ? h.span
        .class("chip")
        .attr("data-tone", "person")
        .children(failure === undefined ? "failed" : `failed: ${failureWords(failure)}`)
    : null;

/** The model a call was sent to. */
export const modelCell = <M>(h: H<M>, model: ModelReference | undefined) =>
  model === undefined ? h.span.class("none").children(ABSENT) : modelWords(model);

const noReport = <M>(h: H<M>) => h.span.class("none").children("no report");

/** The calls of a card: tokens and cost with the marks they were sent with, and a legend. */
export const callsTable = <M>(
  h: H<M>,
  rows: ReadonlyArray<CallRow>,
  /** The labels of the card's other marks (scores, thresholds, a budget limit), listed in the same legend. */
  others: ReadonlyArray<TrustLabel> = [],
) => {
  const metered = rows.flatMap((row) => (row.metered === undefined ? [] : [row.metered]));
  const labels = metered.flatMap((entry) => [
    ...(entry.inputTokens === undefined ? [] : [entry.inputTokens.label]),
    ...(entry.outputTokens === undefined ? [] : [entry.outputTokens.label]),
    ...(entry.cost === undefined ? [] : [entry.cost.label]),
  ]);
  const priceList = metered.find((entry) => entry.cost?.label === "converted")?.cost?.priceListVersionId;
  return Table(h, {
    caption: "Calls",
    columns: callColumns,
    rows,
    rowKey: (row) => row.callId,
    legend: legendFor([...labels, ...others], priceList, convertedBasis(metered.map((entry) => entry.cost))),
    cell: (row, column) => {
      const m = row.metered;
      switch (column.key) {
        case "call":
          return [idView(h, row.callId), " ", failureChip(h, row.failed, row.failure)];
        case "model":
          return modelCell(h, row.model);
        case "purpose":
          return row.purpose ?? "";
        case "in":
          return m?.inputTokens === undefined ? noReport(h) : LabelledNumber(h, tokenNumber(m.inputTokens));
        case "out":
          return m?.outputTokens === undefined ? noReport(h) : LabelledNumber(h, tokenNumber(m.outputTokens));
        case "cost":
          return m?.cost === undefined ? noReport(h) : moneyCell(h, m.cost);
        default:
          return h.span.class("none").children(ABSENT);
      }
    },
  });
};

// CARD BODIES

/** A run's budget limit, with its mark. */
export const budgetRow = <M>(h: H<M>, budget: LabelledCount | undefined): readonly [string, View.Input<M>] => [
  "Budget",
  budget === undefined
    ? h.span.class("muted").children(ABSENT)
    : h.span.children(
        "limit ",
        LabelledNumber(h, { text: `${groupDigits(budget.value)} µUSD`, label: budget.label, word: true }),
      ),
];

const runBody = <M>(h: H<M>, started: TraceEntry): Kids<M> => [
  kv(h, [
    ["Identity", started.identity ?? h.span.class("muted").children(ABSENT)],
    ...(started.purpose === undefined ? [] : [["Purpose", started.purpose] as const]),
    budgetRow(h, started.budgetLimit),
  ]),
  absentLine(h, `What the run proposed, and its confidence, are ${ABSENT}.`),
];

/** The intake check: the score against its threshold, both with their marks. */
export const intakeChecks = <M>(h: H<M>, entry: TraceEntry) =>
  entry.score === undefined
    ? absentLine(h, `The score is ${ABSENT}.`)
    : h.div.class("checks").children(
        checkRow(h, "legible", {
          tone: passTone(entry.passed),
          icon: passIcon(entry.passed),
          text: ["Legible receipt: ", scoreNumber(h, entry.score), " from the scoring model"],
          end: entry.threshold === undefined ? "" : ["passes at ", scoreNumber(h, entry.threshold)],
        }),
      );

/** A field check: each field's score against the one threshold, toned by whether it reached it as the check sent. */
export const fieldChecks = <M>(h: H<M>, entry: TraceEntry) =>
  entry.scores === undefined
    ? absentLine(h, `The scores are ${ABSENT}.`)
    : h.div.class("checks").children(
        entry.scores.map(({ field, score }) =>
          checkRow(h, field, {
            tone: undefined,
            icon: undefined,
            text: [
              `${capital(nameWords(field))} matches the image: `,
              scoreNumber(h, score),
              " from the scoring model",
            ],
            end: entry.threshold === undefined ? "" : ["passes at ", scoreNumber(h, entry.threshold)],
          }),
        ),
        checkRow(h, "result", {
          tone: passTone(entry.passed),
          icon: passIcon(entry.passed),
          text: "Field check",
          end: entry.passed === undefined ? ABSENT : entry.passed ? "passed" : "failed",
        }),
      );

/** A reason check: each named check and whether it passed, as sent. */
export const reasonChecks = <M>(h: H<M>, entry: TraceEntry) =>
  entry.checks === undefined
    ? absentLine(h, `The checks are ${ABSENT}.`)
    : h.div.class("checks").children(
        entry.checks.map(({ check, passed }) =>
          checkRow(h, check, {
            tone: passTone(passed),
            icon: passIcon(passed),
            text: capital(nameWords(check)),
            end: passed ? "passed" : "failed",
          }),
        ),
      );

/** The level step: earned or not, the fixed triggers that fired, and whether a shadow run follows. */
export const levelChecks = <M>(h: H<M>, entry: TraceEntry): Kids<M> => [
  h.div.class("checks").children(
    entry.earned === undefined
      ? null
      : checkRow(h, "earned", {
          tone: entry.earned ? "accept" : "person",
          icon: entry.earned ? "check" : "x",
          text: "Kind earned by the live student version",
          end: entry.earned ? "earned" : "not earned",
        }),
    (entry.triggers ?? []).map((trigger) =>
      checkRow(h, `trigger-${trigger}`, {
        tone: "person",
        icon: "alert",
        text: `Fixed trigger: ${nameWords(trigger)}`,
        end: "fired",
      }),
    ),
  ),
  entry.triggers === undefined
    ? absentLine(h, `The triggers are ${ABSENT}.`)
    : absentLine(h, "Only the fixed triggers that fired are recorded."),
  entry.shadow === true ? h.p.class("small muted").children("The student decides after the exit, as a shadow.") : null,
  entry.bundleVersionId === undefined ? null : kv(h, [["Bundle version", idView(h, entry.bundleVersionId)]]),
];

/** The verdict: finance's outcome, the judge (an id: names are not in the export) and the form. */
export const verdictBody = <M>(h: H<M>, entry: TraceEntry): Kids<M> => {
  const form = entry.verdictForm;
  return [
    kv(h, [
      ["Verdict", entry.outcome ?? h.span.class("muted").children(ABSENT)],
      ["Judge", entry.judge === undefined ? h.span.class("muted").children(ABSENT) : idView(h, entry.judge)],
      ...(form === undefined
        ? [["Form", h.span.class("muted").children(ABSENT)] as const]
        : [["Band", form.band] as const, ["Clause", form.clause] as const, ["Category", form.category] as const]),
    ]),
    form === undefined ? null : h.p.class("quote").children(form.reason),
  ];
};

/** The reversal: the issued outcome and finance's. */
export const reversalBody = <M>(h: H<M>, entry: TraceEntry) =>
  kv(h, [
    ["Issued", entry.issued === undefined ? h.span.class("muted").children(ABSENT) : outcomeWords(entry.issued)],
    ["Judged", entry.judged === undefined ? h.span.class("muted").children(ABSENT) : outcomeWords(entry.judged)],
  ]);

/** The image of the job, read once by its id through the image endpoint (AD-22). */
export type ImageState = Readonly<{
  imageId: string | undefined;
  /**
   * Where the lookup of the image id in the `jobs` export stands: not settled yet, failed, or settled (with or without
   * an id for this job).
   */
  lookup: "pending" | "failed" | "settled";
  result: AsyncResult.AsyncResult<string, Failure> | undefined;
}>;

export const imageView = <M>(h: H<M>, image: ImageState): Kids<M> => [
  kv(h, [
    [
      "Image",
      image.imageId !== undefined
        ? idView(h, image.imageId)
        : h.span
            .class("muted")
            .children(
              image.lookup === "failed"
                ? "The image could not be loaded."
                : image.lookup === "settled"
                  ? "No image id for this job in the jobs export."
                  : "Looking up the image",
            ),
    ],
  ]),
  image.result === undefined
    ? null
    : AsyncResult.match(image.result, {
        onInitial: () =>
          h.div.class("receipt receipt--view").attr("aria-busy", "true").children(h.span.class("skeleton")),
        onFailure: () => h.p.class("small muted").attr("role", "status").children("The image could not be loaded."),
        onSuccess: ({ value }) =>
          h.div
            .class("receipt receipt--view")
            .children(h.img.attrs({ src: value, alt: "The receipt image of this job, as stored" })),
      }),
];

/** The labels of the marks a step card draws outside its calls table: scores, thresholds, a budget limit. */
export const markLabelsOf = (card: TraceCard): ReadonlyArray<TrustLabel> =>
  card.entries.flatMap((entry) => [
    ...(entry.event === "IntakeChecked" && entry.score !== undefined ? [entry.score.label] : []),
    ...(entry.event === "FieldChecked" ? (entry.scores ?? []).map(({ score }) => score.label) : []),
    ...((entry.event === "IntakeChecked" || entry.event === "FieldChecked") && entry.threshold !== undefined
      ? [entry.threshold.label]
      : []),
    ...(entry.event === "RunStarted" && entry.budgetLimit !== undefined ? [entry.budgetLimit.label] : []),
  ]);

/** `p.legend` for marks drawn outside any table, as the table's own legend draws it. */
const legendLine = <M>(h: H<M>, labels: ReadonlyArray<TrustLabel>) =>
  labels.length === 0
    ? null
    : h.p
        .class("legend")
        .attr("aria-label", "Trust labels")
        .children(
          legendFor(labels, undefined).map(({ label, words }) =>
            h.span
              .key(label)
              .class("trust")
              .attr("data-trust", label)
              .children(words ?? trustWords[label]),
          ),
        );

const stepBody = <M>(h: H<M>, card: TraceCard): Kids<M> => {
  const started = entryOf(card, "RunStarted");
  const intake = entryOf(card, "IntakeChecked");
  const field = entryOf(card, "FieldChecked");
  const reason = entryOf(card, "ReasonChecked");
  const level = entryOf(card, "LevelChosen");
  const calls = callsOf(card);
  return [
    ...(started === undefined ? [] : runBody(h, started)),
    intake === undefined ? null : intakeChecks(h, intake),
    field === undefined ? null : fieldChecks(h, field),
    reason === undefined ? null : reasonChecks(h, reason),
    ...(level === undefined ? [] : levelChecks(h, level)),
    ...(calls.length === 0 ? [legendLine(h, markLabelsOf(card))] : callsTable(h, calls, markLabelsOf(card))),
  ];
};

const cardBody = <M>(h: H<M>, card: TraceCard, image: Kids<M>): Kids<M> => {
  const first = card.entries[0];
  switch (card.kind) {
    case "pass-up":
      return [
        h.p
          .class("reason")
          .children(`Trigger: ${first?.trigger === undefined ? ABSENT : triggerWords(first.trigger)}.`),
        first?.step === undefined ? null : h.p.class("small muted").children(`Next step: ${stepWords(first.step)}.`),
      ];
    case "hand-off":
      return [
        kv(h, [
          [
            "Trigger",
            first?.trigger === undefined ? h.span.class("muted").children(ABSENT) : triggerWords(first.trigger),
          ],
        ]),
        ...image,
      ];
    case "exit":
      return [
        first?.reason === undefined ? null : h.p.class("reason").children(first.reason),
        kv(h, [["Standing", "provisional until the payment run"]]),
        ...image,
      ];
    case "verdict":
      return [...(first === undefined ? [] : verdictBody(h, first)), ...image];
    case "reversal":
      return [first === undefined ? null : reversalBody(h, first), ...image];
    case "event":
      return [first?.event === "JobReceived" ? kv(h, [["Received", utcText(first.at)]]) : null, ...image];
    case "step":
      return [...stepBody(h, card), ...image];
  }
};

const cardIcon: Partial<Record<TraceCard["kind"], TraceIcon>> = { "pass-up": "up", "hand-off": "person" };

const cardHead = <M>(h: H<M>, card: TraceCard) => {
  const level = levelOf(card);
  const isStatus = card.kind !== "step" && card.kind !== "event";
  const statusIcon: TraceIcon | undefined =
    cardIcon[card.kind] ??
    (card.kind === "exit" || card.kind === "verdict" ? (toneOf(card) === "reject" ? "x" : "check") : undefined);
  const chosen = entryOf(card, "LevelChosen");
  return h.header
    .class("card-head")
    .children(
      isStatus
        ? h.span.class("status").children(statusIcon === undefined ? null : icon(h, statusIcon), titleOf(card))
        : h.h2.class("card-title").children(titleOf(card)),
      level === undefined || card.kind !== "step"
        ? null
        : levelMark(h, level, chosen === undefined ? `${level} level` : `${level} level chosen`),
      h.span
        .class("tl-events")
        .children(card.entries.map((entry) => h.span.key(entry.eventId).class("event").children(entry.event))),
    );
};

const cardName: Record<TraceCard["kind"], string> = {
  step: "event",
  event: "event",
  "pass-up": "pass-up",
  "hand-off": "exit",
  exit: "exit",
  verdict: "verdict",
  reversal: "reversal",
};

/** `ol.timeline`: one step per card, the job's image in its Entry card. */
export const timeline = <M>(h: H<M>, cards: ReadonlyArray<TraceCard>, image: ImageState) => {
  const imageCard = (cards.find((card) => card.step === "entry") ?? cards[0])?.key;
  return h.ol
    .class("timeline")
    .attr("aria-label", "Record events in order")
    .children(
      cards.map((card, at) => {
        const tone = toneOf(card);
        const shadow = card.step === "shadow/decide";
        const isRun = card.entries.some((entry) => entry.event === "RunStarted");
        return h.li
          .key(card.key)
          .class("tl-step")
          .attr("data-tone", tone)
          .children(
            h.div
              .class("tl-node")
              .children(h.span.class("tl-num").children(card.kind === "pass-up" ? icon(h, "up") : String(at + 1))),
            h.div.class("tl-body").children(
              h.article
                .class(shadow ? "card card--quiet" : "card")
                .attr("data-card", isRun ? "run" : cardName[card.kind])
                .attr("data-tone", tone)
                .children(
                  cardHead(h, card),
                  h.div
                    .class("card-body")
                    .children(
                      shadow
                        ? h.p
                            .class("small muted")
                            .children("The student decided after the exit. Its output is recorded and never used.")
                        : null,
                      cardBody(h, card, card.key === imageCard ? imageView(h, image) : []),
                    ),
                ),
            ),
          );
      }),
    );
};

// ENERGY

const energyParts = (energy: TraceEnergy): ReadonlyArray<readonly [string, string, PricedSum]> => [
  ...(energy.live === undefined ? [] : [["live", "Live", energy.live] as const]),
  ...(energy.shadow === undefined ? [] : [["shadow", "Shadow", energy.shadow] as const]),
  ...(energy.replayShare === undefined ? [] : [["replay", "Replay share", energy.replayShare] as const]),
];

const priceListsOf = <M>(h: H<M>, sum: PricedSum) =>
  sum.priceListVersionIds === undefined
    ? null
    : h.span.class("cell-sub").children("price lists ", sum.priceListVersionIds.map((id) => shortId(id)).join(", "));

/** The energy of the job: the parts the export sent, its total when it sent one, and the calls in none of the sums. */
export const energyCard = <M>(h: H<M>, energy: TraceEnergy | undefined) => {
  const head = h.header
    .class("card-head")
    .children(
      h.h2.class("card-title").children("Energy of this job"),
      h.span.class("muted small").children("every metered call the job caused"),
    );
  if (energy === undefined) {
    return h.article
      .class("card")
      .attr("data-card", "energy")
      .children(head, h.div.class("card-body").children(absentLine(h, `The energy of this job is ${ABSENT}.`)));
  }
  const parts = energyParts(energy);
  const total = energy.total;
  const sums = [...parts.map(([, , sum]) => sum), ...(total === undefined ? [] : [total])];
  const priceList = sums.find((sum) => sum.money.label === "converted")?.money.priceListVersionId;
  const columns: ReadonlyArray<Column> = [
    { key: "part", header: "Purpose" },
    { key: "cost", header: "Cost, µUSD", numeric: true },
  ];
  return h.article
    .class("card")
    .attr("data-card", "energy")
    .children(
      head,
      h.div.class("card-body").children(
        parts.length === 0 && total === undefined
          ? absentLine(h, "No priced call: the export sent no sum.")
          : Table(h, {
              caption: "Energy",
              columns,
              rows: parts,
              rowKey: ([key]) => key,
              legend: legendFor(
                [
                  ...sums.map((sum) => sum.money.label),
                  ...(energy.unpricedCalls.value > 0 ? [energy.unpricedCalls.label] : []),
                ],
                priceList,
                convertedBasis(sums.map((sum) => sum.money)),
              ),
              cell: ([, words, sum], column) =>
                column.key === "part" ? words : [moneyCell(h, sum.money), priceListsOf(h, sum)],
              total:
                total === undefined
                  ? undefined
                  : (column) =>
                      column.key === "part" ? "Energy" : [moneyCell(h, total.money), priceListsOf(h, total)],
            }),
        energy.unpricedCalls.value > 0
          ? h.p.class("small").children(
              LabelledNumber(h, {
                text: groupDigits(energy.unpricedCalls.value),
                label: energy.unpricedCalls.label,
                word: true,
              }),
              " calls have no provider report. Their tokens and cost are unknown and are in none of these sums.",
            )
          : null,
      ),
    );
};

// THE TRACE

export type TraceViewOptions<M> = Readonly<{
  jobId: string | undefined;
  trace: AsyncResult.AsyncResult<TraceExport, TraceFailure> | undefined;
  image: ImageState;
  anchorDate: string;
  onRetry: M;
  /** The walk card of the shown trace (story 107), drawn where the route line was. */
  walk: (trace: TraceExport) => View.Input<M>;
  /** No job chosen while following new jobs: the walk card waiting for the next receipt, in place of "Choose a job". */
  waiting: View.Input<M> | undefined;
}>;

/** The view of the chosen job: its four states, or the regions of the trace in order. */
export const traceView = <M>(h: H<M>, options: TraceViewOptions<M>) => {
  const { jobId, trace } = options;
  if (jobId === undefined || trace === undefined) return options.waiting ?? noJob(h);
  return AsyncResult.match(trace, {
    onInitial: () => loadingTrace(h),
    onFailure: (failure) =>
      Option.match(AsyncResult.error(failure), {
        onNone: () => couldNotLoad(h, options.onRetry),
        onSome: (error) => (error._tag === "NotFound" ? notFound(h, jobId) : couldNotLoad(h, options.onRetry)),
      }),
    onSuccess: ({ value }) => {
      const cards = cardsOf(value.entries);
      return h.div
        .class("stack")
        .children(
          traceHeader(h, value),
          options.walk(value),
          summaryCard(h, value, options.anchorDate),
          timeline(h, cards, options.image),
          energyCard(h, value.energy),
        );
    },
  });
};
