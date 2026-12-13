/**
 * The Cost screen's view functions (story 45, REQ-243, REQ-250, REQ-479, INV-9, INV-20), mockup 05, in the classes of
 * `kernel.css`. Every number is drawn with the label it was sent with; an absent number is a `.none` cell, never 0.
 * Nothing is summed or derived: the table has no total row, since the export sends none.
 *
 * Where the export is narrower than the mockup (the plan's deferrals): no spend-against-the-cap card; no total row;
 * budget stops without a limit or what followed; unreported calls tagged by `answered` only; the price lists named by
 * their version ids only; the analyst's questions in a card of their own, from the `energy` export's `perQuestion`.
 */
import type { Money, TrustLabel } from "@kernel/domain/numbers";
import type { ModelReference } from "@kernel/domain/vocabulary";
import { dateOfWorkingDay } from "@kernel/domain/workingDay";
import type { AsyncResult } from "effect/reactivity";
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
  moneyNumber,
  tokenNumber,
  trustWords,
} from "../../ui/labelledNumber.js";
import { banner, icon } from "../../ui/shell.js";
import { type Column, type LegendEntry, legendOf, Table } from "../../ui/table.js";
import { formatCalendarDate, workingDayText } from "../../ui/workingDay.js";
import { modelWords, shortId } from "../trace/timeline.js";
import { utcText } from "../trace/view.js";
import type { BudgetStopRow, CostRow, CostValue, QuestionCostRow, UnreportedRow } from "./queries.js";

type H<M> = Html.H<M>;

/** The identity the cost export shows a scoring-model call under: it has calls and no runs. */
export const SCORING_MODEL = "scoring model";

/** An absent number, in a table cell. */
export const NOT_REPORTED = "not reported";

const capital = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

/** The working days the select offers: from the session's working day down to 1, newest first. */
export const daysUpTo = (workingDay: number): ReadonlyArray<number> => {
  const days: Array<number> = [];
  for (let day = workingDay; day >= 1; day--) days.push(day);
  return days.length === 0 ? [workingDay] : days;
};

const none = <M>(h: H<M>, text: string) => h.span.class("none").children(text);

const idView = <M>(h: H<M>, id: string) => h.span.class("id").attr("title", id).children(shortId(id));

const jobLink = <M>(h: H<M>, jobId: string | undefined) =>
  jobId === undefined
    ? none(h, "no job")
    : h.a
        .class("id")
        .attrs({ href: AppRoute.print(AppRoute.ConsoleTraceJob({ params: { jobId } })), title: jobId })
        .children(shortId(jobId));

const levelMark = <M>(h: H<M>, level: string | undefined, suffix = "") =>
  h.span
    .class("level")
    .attr("data-level", level ?? "none")
    .children(`${level ?? "none"}${suffix}`);

const modelCell = <M>(h: H<M>, model: ModelReference) => [
  model.modelId,
  h.br,
  h.span.class("muted").children(`on ${model.provider}`),
];

/** A cost in a table cell: digits only, the unit in the column head, the price list and its basis in the title. */
const moneyCell = <M>(h: H<M>, money: NonNullable<CostRow["cost"]>) => {
  const number = moneyNumber(money);
  return LabelledNumber(h, {
    ...number,
    text: groupDigits(money.microUsd),
    title: `${number.title ?? ""}${basisSuffix(money.basis)}`,
  });
};

/**
 * The legend's words; a converted mark names the price lists the costs were converted through, then their basis when
 * any carries one (story 63, REQ-592).
 */
const legendFor = (
  labels: ReadonlyArray<TrustLabel>,
  priceLists: ReadonlyArray<string>,
  costs: ReadonlyArray<Money | undefined>,
): ReadonlyArray<LegendEntry> =>
  legendOf(labels).map(({ label }) =>
    label === "converted" && priceLists.length > 0
      ? {
          label,
          words: `converted, price list ${priceLists.map(shortId).join(", ")}${basisSuffix(
            basisOfAll(costs.flatMap((cost) => (cost?.label === "converted" ? [cost.basis] : []))),
          )}`,
        }
      : { label, words: trustWords[label] },
  );

/** The distinct price-list versions the rows' costs name, in row order. Listing ids is not computing. */
export const priceListsOf = (rows: ReadonlyArray<CostRow>): ReadonlyArray<string> => [
  ...new Set(rows.flatMap((row) => (row.cost === undefined ? [] : [row.cost.priceListVersionId]))),
];

// HEAD

export type ViewHeadOptions<M> = Readonly<{
  day: number;
  days: ReadonlyArray<number>;
  anchorDate: string;
  onChangeDay: (value: string) => M;
}>;

/** `header.view-head`: the title, the working-day select (a parameter of the export request) and the lede. */
export const viewHead = <M>(h: H<M>, options: ViewHeadOptions<M>) =>
  h.header.class("view-head").children(
    h.h1.class("view-title").children("Cost"),
    h.div.class("view-tools").children(
      h.label.class("sr").attr("for", "cost-day").children("Working day"),
      h.select
        .class("select select--inline")
        .attr("id", "cost-day")
        .value(String(options.day))
        .on("change", ({ value }) => options.onChangeDay(value))
        .children(
          options.days.map((day) =>
            h.option
              .key(String(day))
              .attr("value", String(day))
              .children(capital(workingDayText(options.anchorDate, day))),
          ),
        ),
    ),
    h.p.class("view-lede").children("Every call is metered by the kernel. A run never sees these numbers."),
  );

// STATES

/** Skeleton cards in the shape of the tables. The select stays above them. */
export const loadingCost = <M>(h: H<M>) =>
  h.div
    .class("stack")
    .attrs({ "aria-busy": "true", "aria-label": "Loading cost" })
    .children(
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
      h.div
        .class("card")
        .children(
          h.div
            .class("card-body")
            .children(h.span.class("skeleton").attr("data-w", "20"), h.span.class("skeleton").attr("data-w", "70")),
        ),
    );

/** The cost export could not be read: a reject banner with "Try again". */
export const couldNotLoad = <M>(h: H<M>, onRetry: M) =>
  banner(h, {
    tone: "reject",
    icon: "alert",
    role: "alert",
    text: "Cost could not be loaded.",
    action: { label: "Try again", onPress: onRetry },
  });

/** Nothing metered on the day: one icon, one heading, one sentence. */
export const noCalls = <M>(h: H<M>) =>
  h.div
    .class("empty")
    .children(icon(h, "inbox"), h.h2.children("No calls in this range."), h.p.children("Choose another working day."));

/** Whether the day holds nothing: no rows, no lists, and (when they were read) no questions. */
export const isEmptyDay = (cost: CostValue, questions: ReadonlyArray<QuestionCostRow> | undefined): boolean =>
  cost.rows.length === 0 &&
  (cost.budgetStops ?? []).length === 0 &&
  (cost.unreportedCalls ?? []).length === 0 &&
  questions !== undefined &&
  questions.length === 0;

// CARDS

const cardHead = <M>(h: H<M>, title: string, meta: string) =>
  h.header
    .class("card-head")
    .children(h.h2.class("card-title").children(title), h.span.class("muted small").children(meta));

const callColumns: ReadonlyArray<Column> = [
  { key: "identity", header: "Identity" },
  { key: "level", header: "Level" },
  { key: "model", header: "Model and provider" },
  { key: "runs", header: "Runs", numeric: true },
  { key: "calls", header: "Calls", numeric: true },
  { key: "in", header: "Tokens in", numeric: true },
  { key: "out", header: "Tokens out", numeric: true },
  { key: "cost", header: "Cost, µUSD", numeric: true },
  { key: "stops", header: "Budget stops", numeric: true },
  { key: "unreported", header: "Calls without a provider report", numeric: true },
];

const rowKey = (row: CostRow) =>
  [
    row.identity,
    row.model.provider,
    row.model.modelId,
    row.level ?? "",
    row.purpose,
    row.cost?.priceListVersionId ?? "",
  ].join("|");

/** The calls and runs of the day, one row per row the export sent, in its order. */
export const callsCard = <M>(h: H<M>, rows: ReadonlyArray<CostRow>, anchorDate: string, day: number) => {
  const scripted = rows.some(
    (row) => row.inputTokens?.source === "scripted" || row.outputTokens?.source === "scripted",
  );
  const labels = rows.flatMap((row) => {
    const isRun = row.identity !== SCORING_MODEL;
    return [
      row.calls.label,
      row.unreported.label,
      ...(isRun ? [row.runs.label, row.budgetStops.label] : []),
      ...(row.inputTokens === undefined ? [] : [row.inputTokens.label]),
      ...(row.outputTokens === undefined ? [] : [row.outputTokens.label]),
      ...(row.cost === undefined ? [] : [row.cost.label]),
    ];
  });
  const [table, legend] = Table(h, {
    caption: "By identity, level, model and provider",
    columns: callColumns,
    rows,
    rowKey,
    legend: legendFor(
      labels,
      priceListsOf(rows),
      rows.map((row) => row.cost),
    ),
    cell: (row, column): View.Input<M> => {
      const notARun = row.identity === SCORING_MODEL;
      switch (column.key) {
        case "identity":
          return row.purpose === "live"
            ? row.identity
            : [row.identity, " ", h.span.class("muted").children(row.purpose)];
        case "level":
          return levelMark(h, row.level);
        case "model":
          return modelCell(h, row.model);
        case "runs":
          return notARun ? none(h, "not a run") : LabelledNumber(h, countNumber(row.runs));
        case "calls":
          return LabelledNumber(h, countNumber(row.calls));
        case "in":
          return row.inputTokens === undefined
            ? none(h, NOT_REPORTED)
            : LabelledNumber(h, tokenNumber(row.inputTokens));
        case "out":
          return row.outputTokens === undefined
            ? none(h, NOT_REPORTED)
            : LabelledNumber(h, tokenNumber(row.outputTokens));
        case "cost":
          return row.cost === undefined ? none(h, NOT_REPORTED) : moneyCell(h, row.cost);
        case "stops":
          return notARun ? none(h, "not a run") : LabelledNumber(h, countNumber(row.budgetStops));
        case "unreported":
          return LabelledNumber(h, countNumber(row.unreported));
        default:
          return null;
      }
    },
  });
  return h.article
    .class("card")
    .attr("data-card", "cost-table")
    .children(
      cardHead(h, `Calls and runs, working day ${day}`, formatCalendarDate(dateOfWorkingDay(anchorDate, day))),
      rows.length === 0
        ? h.div.class("card-body").children(h.p.class("small muted").children("No call on this working day."))
        : table,
      scripted
        ? h.footer
            .class("card-foot")
            .children(
              h.span.children(
                "The scripted provider answered these calls. Its token counts are estimated, and no provider was paid.",
              ),
            )
        : null,
      h.footer
        .class("card-foot")
        .children(
          h.span.children(
            "The scoring model is not an agent: it has calls and no runs. A call without a provider report is counted under Calls and is in no token or cost sum.",
          ),
        ),
      legend === null ? null : h.footer.class("card-foot").children(legend),
    );
};

const questionColumns: ReadonlyArray<Column> = [
  { key: "question", header: "Question" },
  { key: "day", header: "Working day" },
  { key: "cost", header: "Cost, µUSD", numeric: true },
];

export type QuestionsState = AsyncResult.AsyncResult<ReadonlyArray<QuestionCostRow>, Failure>;

/** The analyst's questions of the day, one row per question as the `energy` export sent it, with no sum. */
export const questionsCard = <M>(
  h: H<M>,
  questions: QuestionsState,
  options: Readonly<{ anchorDate: string; day: number; onRetry: M }>,
) => {
  const body = (): View.Input<M> => {
    if (questions._tag === "Initial") {
      return h.div.class("card-body").children(h.span.class("skeleton").attr("data-w", "70"));
    }
    if (questions._tag === "Failure") {
      return h.div.class("card-body").children(
        banner(h, {
          tone: "reject",
          icon: "alert",
          role: "alert",
          text: "The analyst's questions could not be loaded.",
          action: { label: "Try again", onPress: options.onRetry },
        }),
      );
    }
    const rows = questions.value;
    if (rows.length === 0) {
      return h.div
        .class("card-body")
        .children(h.p.class("small muted").children("No question with a priced call on this working day."));
    }
    const labels = rows.map((row) => row.cost.label);
    const lists = [...new Set(rows.flatMap((row) => row.priceListVersionIds ?? [row.cost.priceListVersionId]))];
    const [table, legend] = Table(h, {
      caption: "One row per question",
      columns: questionColumns,
      rows,
      rowKey: (row) => row.questionId,
      legend: legendFor(
        labels,
        lists,
        rows.map((row) => row.cost),
      ),
      cell: (row, column): View.Input<M> => {
        switch (column.key) {
          case "question":
            return idView(h, row.questionId);
          case "day":
            return row.workingDay === undefined
              ? none(h, "not in the export")
              : workingDayText(options.anchorDate, row.workingDay);
          case "cost":
            return moneyCell(h, row.cost);
          default:
            return null;
        }
      },
    });
    // The legend sits in the card's foot, as in the calls-and-runs card.
    return [table, legend === null ? null : h.footer.class("card-foot").children(legend)];
  };
  return h.article
    .class("card")
    .attr("data-card", "questions")
    .children(
      cardHead(h, "Analyst questions", workingDayText(options.anchorDate, options.day)),
      h.div
        .class("card-body")
        .children(
          h.p
            .class("small muted")
            .children(
              "The calls made to answer questions (purpose question). Their cost is reported beside energy per decision, never inside it. A question with no priced call is not listed.",
            ),
        ),
      body(),
    );
};

const stopColumns: ReadonlyArray<Column> = [
  { key: "run", header: "Run" },
  { key: "identity", header: "Identity and level" },
  { key: "model", header: "Model and provider" },
  { key: "day", header: "Working day" },
  { key: "at", header: "Started, UTC" },
  { key: "job", header: "Job" },
];

/** The runs the kernel stopped on their budget, as the export lists them. */
export const budgetStopsCard = <M>(
  h: H<M>,
  stops: ReadonlyArray<BudgetStopRow> | undefined,
  anchorDate: string,
  day: number,
) =>
  h.article
    .class("card")
    .attr("data-card", "budget-stops")
    .children(
      cardHead(h, "Budget stops", workingDayText(anchorDate, day)),
      h.div
        .class("card-body")
        .children(
          h.p
            .class("small muted")
            .children(
              stops === undefined
                ? "The export sent no list of budget stops."
                : stops.length === 0
                  ? "No run was stopped on its budget on this working day."
                  : "The kernel ended each of these runs when it went over its limit, and discarded its proposal.",
            ),
        ),
      stops === undefined || stops.length === 0
        ? null
        : Table(h, {
            caption: "Runs stopped on their budget",
            columns: stopColumns,
            rows: stops,
            rowKey: (stop) => stop.runId,
            legend: [],
            cell: (stop, column): View.Input<M> => {
              switch (column.key) {
                case "run":
                  return idView(h, stop.runId);
                case "identity":
                  return [stop.identity, ", ", levelMark(h, stop.level, " level")];
                case "model":
                  return stop.model === undefined ? none(h, "no call") : modelWords(stop.model);
                case "day":
                  return workingDayText(anchorDate, stop.workingDay);
                case "at":
                  return utcText(stop.at);
                case "job":
                  return jobLink(h, stop.jobId);
                default:
                  return null;
              }
            },
          })[0],
    );

const unreportedColumns: ReadonlyArray<Column> = [
  { key: "call", header: "Call" },
  { key: "identity", header: "Identity and level" },
  { key: "model", header: "Model and provider" },
  { key: "at", header: "Started, UTC" },
  { key: "day", header: "Working day" },
  { key: "job", header: "Job" },
];

/** The calls without a provider report: no end event, or an answer with no usage. A failed call is counted only. */
export const unreportedCard = <M>(
  h: H<M>,
  calls: ReadonlyArray<UnreportedRow> | undefined,
  anchorDate: string,
  day: number,
) =>
  h.article
    .class("card")
    .attr("data-card", "no-report")
    .children(
      cardHead(h, "Calls without a provider report", workingDayText(anchorDate, day)),
      h.div
        .class("card-body")
        .children(
          h.p
            .class("small muted")
            .children(
              calls === undefined
                ? "The export sent no list of calls without a provider report."
                : calls.length === 0
                  ? "Every call of this working day has a provider report or failed with a tag."
                  : "Their tokens and cost are unknown and are in no sum above. A failed call is counted under Calls only.",
            ),
        ),
      calls === undefined || calls.length === 0
        ? null
        : Table(h, {
            caption: "Calls with no usage reported",
            columns: unreportedColumns,
            rows: calls,
            rowKey: (call) => call.callId,
            legend: [],
            cell: (call, column): View.Input<M> => {
              switch (column.key) {
                case "call":
                  return [
                    idView(h, call.callId),
                    " ",
                    h.span
                      .class("chip")
                      .attr("data-tone", "person")
                      .children(call.answered ? "no usage in the response" : "no end event"),
                  ];
                case "identity":
                  return [call.identity, ", ", levelMark(h, call.level, call.level === undefined ? "" : " level")];
                case "model":
                  return modelWords(call.model);
                case "at":
                  return utcText(call.at);
                case "day":
                  return workingDayText(anchorDate, call.workingDay);
                case "job":
                  return jobLink(h, call.jobId);
                default:
                  return null;
              }
            },
          })[0],
    );

/** The price lists every cost of the day names, by version id. */
export const priceListsCard = <M>(h: H<M>, rows: ReadonlyArray<CostRow>) => {
  const lists = priceListsOf(rows);
  return h.article
    .class("card")
    .attr("data-card", "price-list")
    .children(
      h.header.class("card-head").children(h.h2.class("card-title").children("Price lists")),
      h.div.class("card-body").children(
        lists.length === 0
          ? h.p.class("small muted").children("No cost of this working day names a price list.")
          : h.p.class("small").children(
              "Every cost above was converted through ",
              lists.length === 1 ? "price list " : "price lists ",
              lists.flatMap((id, index) => [index === 0 ? null : ", ", h.span.key(id).class("id").children(id)]),
              ".",
            ),
      ),
    );
};
