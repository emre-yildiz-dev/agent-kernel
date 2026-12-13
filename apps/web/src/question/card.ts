/**
 * The answer card (story 70, REQ-325, REQ-362, AD-20, AD-21; mockups 01 and 03; EXPERIENCE.md, "An answer card's
 * states"). Two parts in a fixed order: first the kernel's part ("From your receipts" or "From the record": the lookup
 * in words, the kernel's figures with their trust marks, the rows), then "A model's interpretation" in its dashed box.
 *
 * - **Values as sent.** Every figure is an entry of the export's `figures`, drawn with `LabelledNumber`; the card counts
 *   nothing, not even its rows. The model's text is drawn as one text node inside `.interp` and never parsed: a number
 *   in it stays there. Its citations are drawn after the text, each a link to its row.
 * - **Reads.** While the question's workflow runs, the export answers 409 and the card is pending; each update notice
 *   refetches it (`RecordExports`). A recorded answer never changes, so the card copies it into its model and disables
 *   its query: an operator hears every event and would otherwise refetch every answer on each notice.
 * - **Actions.** None but "Ask again" after a failure, which sends the same text as a new `Question` and emits the new
 *   entry, and "Try again" when the export could not be read, which refetches and never sends again. Nothing turns an
 *   answer into anything (AD-21 rule 7).
 */
import type { QuestionRefusal } from "@kernel/domain/messages/out/exports/answer";
import { QuestionCost } from "@kernel/domain/messages/out/exports/energy";
import type { Money, MoneyBasis } from "@kernel/domain/numbers";
import type { PlannedQuery } from "@kernel/domain/query";
import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Failure, failureCopy } from "../api/failure.js";
import { RefetchExports } from "../refresh.js";
import { AppRoute } from "../routes.js";
import {
  basisOfAll,
  basisSuffix,
  basisWords,
  countNumber,
  groupDigits,
  LabelledNumber,
  type LabelledNumberOptions,
  moneyNumber,
  trustWords,
} from "../ui/labelledNumber.js";
import { banner, icon } from "../ui/shell.js";
import { workingDayText } from "../ui/workingDay.js";
import {
  AnswerExport,
  type Answered,
  AnswerQuery,
  type AnswerRow,
  QuestionCostQuery,
  SendOutcome,
  SendQuestion,
} from "./answer.js";
import { AskedOutcome, AskedQuestion, AskSurface, askedOf, QuestionMessage, timeText } from "./thread.js";

// ICONS — the mockups' sprite, drawn inline; `shell.ts` holds the shared ones.

type CardIcon = "lock" | "shield";

const iconPaths: { readonly [I in CardIcon]: ReadonlyArray<string> } = {
  lock: ["M6.5 11h11v9h-11z", "M8.5 11V8a3.5 3.5 0 0 1 7 0v3"],
  shield: ["M12 3.5l7 2.5v5.5c0 4.3-3 7.6-7 9-4-1.4-7-4.7-7-9V6z"],
};

const cardIcon = <M>(h: Html.H<M>, name: CardIcon) =>
  h.svg
    .class("icon")
    .attrs({ viewBox: "0 0 24 24", "aria-hidden": "true" })
    .children(iconPaths[name].map((d) => h.path.attr("d", d)));

// WORDS

/** The words of each surface: the employee reads about their receipts, the operator about the record. */
const surfaceWords = {
  employee: {
    part: "From your receipts",
    working: "Looking in your receipts",
    outside:
      "You can ask about your own receipts and their answers. Other people's receipts are outside what you can see.",
    limit: "Ask again tomorrow. Receipts can still be sent.",
  },
  operator: {
    part: "From the record",
    working: "Looking in the record",
    outside: "No lookup this console allows fits the question. The record holds jobs and their traces.",
    limit: "The count starts again with the next UTC day. The limit is a setting.",
  },
} as const;

/** "working day 3, Mon 30 Nov 2026 to working day 5, …": the days a query was limited to. */
const daysWords = (filters: { readonly fromDay?: number; readonly toDay?: number }, anchorDate: string | null) => {
  const day = (n: number) => (anchorDate === null ? `working day ${n}` : workingDayText(anchorDate, n));
  if (filters.fromDay !== undefined && filters.toDay !== undefined) {
    return filters.fromDay === filters.toDay
      ? `on ${day(filters.fromDay)}`
      : `from ${day(filters.fromDay)} to ${day(filters.toDay)}`;
  }
  if (filters.fromDay !== undefined) return `from ${day(filters.fromDay)}`;
  if (filters.toDay !== undefined) return `up to ${day(filters.toDay)}`;
  return undefined;
};

const exportWords: { readonly [N in Exclude<PlannedQuery["_tag"], "NoQuery">]: string } = {
  jobs: "jobs",
  trace: "trace entries",
  financeQueue: "the finance queue",
  energy: "energy per decision",
  cost: "the cost of calls",
  evals: "the evals",
  settingsLog: "the settings log",
  memory: "the precedents in memory",
  drill: "the drill",
};

/**
 * The query the kernel ran, in words: "Looked up: your receipts, decided at the teacher level, with their count. Up to
 * 50 rows." The scope is the kernel's: the employee's words say "your" because the kernel reads only their jobs.
 */
export const lookedUp = (query: PlannedQuery, surface: AskSurface, anchorDate: string | null): string => {
  if (query._tag === "NoQuery") return "Looked up: nothing. No lookup fits the question.";
  const parts: Array<string> = [];
  switch (query._tag) {
    case "jobs": {
      const { filters } = query;
      parts.push(surface === "employee" ? "your receipts" : "jobs");
      if (filters.jobId !== undefined) parts.push(`job ${filters.jobId}`);
      if (filters.kind !== undefined) parts.push(`of the kind ${filters.kind}`);
      if (filters.level !== undefined) parts.push(`decided at the ${filters.level} level`);
      if (filters.bundleVersionId !== undefined) parts.push(`served by bundle version ${filters.bundleVersionId}`);
      const days = daysWords(filters, anchorDate);
      if (days !== undefined) parts.push(`received ${days}`);
      break;
    }
    case "trace":
      parts.push(
        query.filters.jobId === undefined ? "trace entries" : `the trace entries of job ${query.filters.jobId}`,
      );
      break;
    default: {
      parts.push(exportWords[query._tag]);
      const days =
        "fromDay" in query.filters || "toDay" in query.filters ? daysWords(query.filters, anchorDate) : undefined;
      if (days !== undefined) parts.push(days);
    }
  }
  const aggregate = query.aggregate;
  if (aggregate !== undefined) {
    parts.push(aggregate._tag === "Count" ? "with their count" : `with the sum of ${aggregate.field}`);
  }
  return `Looked up: ${parts.join(", ")}. Up to ${groupDigits(query.rowCap)} rows.`;
};

// MODEL

export const CardModel = Schema.Struct({
  /** The recorded answer, once the export holds it; the query is disabled from then on. */
  settled: Schema.NullOr(AnswerExport),
  /** The operator's card: the question's own cost, the latest row the energy export sent. */
  cost: Schema.NullOr(QuestionCost),
  /** The cost was read after the answer was recorded, so no call of the question is still to come: read no more. */
  costFinal: Schema.Boolean,
  /** "Ask again" did not reach the kernel: why. */
  againFailed: Schema.NullOr(Failure),
});
export type CardModel = typeof CardModel.Type;

export const CardMessage = UiSchema.TaggedEnum({
  SettledAnswer: { answer: AnswerExport },
  FoundCost: { cost: QuestionCost },
  ClickedAskAgain: {},
  CompletedAskAgain: { outcome: SendOutcome },
  ClickedTryAgain: {},
});
export type CardMessage = typeof CardMessage.Type;

export const CardEvents = UiSchema.TaggedEnum({
  /** "Ask again" sent the same text as a new question: the thread adds this entry. */
  Asked: { entry: AskedQuestion },
});

// VIEW

type H = Html.H<CardMessage>;

type CardProps = Readonly<{
  outcome: AskedOutcome;
  text: string;
  surface: AskSurface;
  time: string;
  anchorDate: string | null;
  questionsPerDay: number | null;
}>;

/** The refusal's words past the daily limit: the limit when the session sent it, else a sentence with no number. */
const limitWords = (props: CardProps): string => {
  if (props.questionsPerDay === null) return surfaceWords[props.surface].limit;
  const n = groupDigits(props.questionsPerDay);
  const questions = props.questionsPerDay === 1 ? "question" : "questions";
  return props.surface === "employee"
    ? `You can ask ${n} ${questions} a day. ${surfaceWords.employee.limit}`
    : `A person can ask ${n} ${questions} a day. ${surfaceWords.operator.limit}`;
};

/**
 * Money as `moneyNumber` writes it, with its basis after the price list in the title, in story 63's words (story 102,
 * REQ-598). Billed money carries no basis and gets no words.
 */
const moneyWithBasis = (money: Money): LabelledNumberOptions => {
  const number = moneyNumber(money);
  return { ...number, title: `${number.title ?? ""}${basisSuffix(money.basis)}` };
};

/**
 * The operator's foot line: the question's own metered cost, labelled, its price list and basis in the title, the
 * basis also in words beside it (story 102, REQ-598), reported beside energy per decision (AD-21 rule 8). Nothing while
 * the energy export holds no row for the question, never a zero.
 */
const costFoot = (h: H, props: CardProps, cost: QuestionCost | null) =>
  props.surface !== "operator" || cost === null
    ? null
    : h.footer
        .class("card-foot")
        .children(
          h.span.children("This question:"),
          LabelledNumber(h, { ...moneyWithBasis(cost.cost), word: true }),
          cost.cost.basis === undefined
            ? null
            : h.span.class("small muted").attr("data-cost-basis", "").children(basisWords[cost.cost.basis]),
          h.span.children("reported beside energy per decision"),
        );

/** The id of a row's `<tr>`: the cite links jump there. */
const rowAnchor = (questionId: string, rowId: string) => `q-${questionId}-row-${rowId}`;

const cardHead = (h: H, props: CardProps) =>
  h.header
    .class("card-head")
    .children(
      (props.surface === "employee" ? h.h2 : h.h3).class("card-title").children("Answer"),
      h.time.class("card-time").children(props.time),
    );

const statusHead = (h: H, props: CardProps, status: ReadonlyArray<unknown>, chip?: string) =>
  h.header
    .class("card-head")
    .children(
      h.span.class("status").children(...(status as Array<never>)),
      chip === undefined ? null : h.span.class("chip").attr("data-tone", "reject").children(chip),
      h.time.class("card-time").children(props.time),
    );

const pendingCard = (h: H, props: CardProps) => {
  const words = surfaceWords[props.surface].working;
  return h.article
    .class("card")
    .attrs({ "data-card": "answer", "data-tone": "pending", "aria-busy": "true" })
    .children(
      statusHead(h, props, [icon(h, "clock"), words]),
      h.div.class("card-body").children(h.div.class("progress").attrs({ role: "progressbar", "aria-label": words })),
    );
};

const unavailableCard = (h: H) =>
  h.article
    .class("card")
    .attrs({ "data-card": "answer", "data-tone": "reject" })
    .children(
      h.div.class("card-body").children(
        banner(h, {
          tone: "reject",
          icon: "alert",
          role: "alert",
          text: "The answer could not be loaded.",
          action: { label: "Try again", onPress: CardMessage.ClickedTryAgain() },
        }),
      ),
    );

const refusedCard = (h: H, props: CardProps, refusal: QuestionRefusal, model: CardModel, sending: boolean) => {
  const words = surfaceWords[props.surface];
  switch (refusal) {
    case "QuestionOutsideCatalogue":
    case "QuestionNoQueryFits":
      return h.article
        .class("card")
        .attrs({ "data-card": "answer", "data-tone": "reject", "data-refusal": refusal })
        .children(
          statusHead(h, props, [cardIcon(h, "lock"), "Not answered"]),
          h.div.class("card-body").children(h.p.class("reason").children(words.outside)),
        );
    case "QuestionPastDailyLimit":
      return h.article
        .class("card")
        .attrs({ "data-card": "answer", "data-tone": "person", "data-refusal": refusal })
        .children(
          statusHead(h, props, [icon(h, "clock"), "Not answered: today's limit is reached"]),
          h.div.class("card-body").children(h.p.class("reason").children(limitWords(props))),
        );
    case "QuestionPlanningFailed":
      return h.article
        .class("card")
        .attrs({ "data-card": "answer", "data-tone": "reject", "data-refusal": refusal })
        .children(
          statusHead(
            h,
            props,
            [icon(h, "alert"), "Not answered"],
            props.surface === "operator" ? `failed: ${refusal}` : undefined,
          ),
          h.div
            .class("card-body")
            .children(
              h.p.class("reason").children("The question could not be answered this time. Nothing was changed."),
            ),
          h.div.class("card-actions").children(
            h.button
              .class("btn btn--secondary")
              .attr("type", "button")
              .disabled(sending)
              .on("click", CardMessage.ClickedAskAgain())
              .children(sending ? "Asking" : "Ask again"),
            model.againFailed === null
              ? null
              : h.p
                  .class("composer-error")
                  .attr("role", "alert")
                  .children(`Not sent. ${failureCopy(model.againFailed)}`),
          ),
        );
  }
};

/** The answer of a job row in words: what the export sent, its reason as written. */
const jobAnswer = (h: H, row: Extract<AnswerRow, { readonly _tag: "jobs" }>["row"]) => {
  if (row.status === "decided" && row.decision !== undefined) {
    return [
      row.decision.outcome === "accept" ? "Accepted" : "Rejected",
      h.br,
      h.span.class("muted").children(row.decision.reason),
    ];
  }
  if (row.status === "handed-off") return ["With a person"];
  return ["Waiting to be read"];
};

type RowCell = Readonly<{ header: string; numeric?: boolean; cell: (row: AnswerRow) => unknown }>;

/** The rows' table: one `<tr>` per row in export order, numbered from 1, each with the id the citations point at. */
const rowsTable = (h: H, props: CardProps, questionId: string, rows: ReadonlyArray<AnswerRow>) => {
  const surface = props.surface;
  const legend = new Set<keyof typeof trustWords>();
  /** The bases of the converted costs, for the legend's `converted` entry (story 102, REQ-598). */
  const convertedBases: Array<MoneyBasis | undefined> = [];
  let columns: ReadonlyArray<RowCell>;
  if (rows.every((row) => row._tag === "jobs")) {
    columns = [
      { header: "Sent", cell: (r) => (r._tag === "jobs" ? timeText(r.row.at, surface, true) : null) },
      ...(surface === "operator"
        ? [
            {
              header: "Job",
              cell: (r: AnswerRow) =>
                r._tag === "jobs"
                  ? h.a
                      .class("id")
                      .attr("href", AppRoute.ConsoleTraceJob.href({ params: { jobId: r.row.jobId } }))
                      .children(r.row.jobId)
                  : null,
            },
          ]
        : []),
      {
        header: "Answer and its reason",
        cell: (r) => (r._tag === "jobs" ? h.span.children(...(jobAnswer(h, r.row) as Array<never>)) : null),
      },
    ];
  } else if (rows.every((row) => row._tag === "trace")) {
    columns = [
      { header: "Event", cell: (r) => (r._tag === "trace" ? h.span.class("id").children(r.row.event) : null) },
      {
        header: "Step",
        cell: (r) =>
          r._tag !== "trace" || r.row.step === undefined
            ? null
            : r.row.level === undefined
              ? r.row.step
              : h.span.class("level").attr("data-level", r.row.level).children(r.row.step),
      },
      {
        header: "Result",
        cell: (r) => {
          if (r._tag !== "trace") return null;
          if (r.row.failure !== undefined) {
            return h.span.class("chip").attr("data-tone", "person").children(`failed: ${r.row.failure}`);
          }
          if (r.row.outcome !== undefined) return r.row.outcome;
          if (r.row.passed !== undefined) return r.row.passed ? "passed" : "failed";
          return null;
        },
      },
      {
        header: "Cost, µUSD",
        numeric: true,
        cell: (r) => {
          if (r._tag !== "trace" || r.row.cost === undefined) return null;
          legend.add(r.row.cost.label);
          if (r.row.cost.label === "converted") convertedBases.push(r.row.cost.basis);
          return LabelledNumber(h, moneyWithBasis(r.row.cost));
        },
      },
    ];
  } else {
    columns = [
      { header: "From", cell: (r) => r._tag },
      { header: "Id", cell: (r) => h.span.class("id").children(r.rowId) },
    ];
  }
  const table = h.div.class("tbl-wrap").children(
    h.table.class("tbl").children(
      h.caption.class("sr").children("The rows the kernel looked up"),
      h.thead.children(
        h.tr.children(
          h.th.children("Row"),
          columns.map((column) =>
            h.th
              .key(column.header)
              .class(column.numeric === true ? "n" : undefined)
              .children(column.header),
          ),
        ),
      ),
      h.tbody.children(
        rows.map((row, index) =>
          h.tr
            .key(row.rowId)
            .attr("id", rowAnchor(questionId, row.rowId))
            .children(
              h.td.children(String(index + 1)),
              columns.map((column) =>
                h.td
                  .key(column.header)
                  .class(column.numeric === true ? "n" : column.header === "Answer and its reason" ? "wrap" : undefined)
                  .children(column.cell(row) as never),
              ),
            ),
        ),
      ),
    ),
  );
  const marks = [...legend];
  return [
    table,
    marks.length === 0
      ? null
      : h.p
          .class("legend")
          .attr("aria-label", "Trust labels")
          .children(
            marks.map((label) =>
              h.span
                .key(label)
                .class("trust")
                .attr("data-trust", label)
                .children(
                  label === "converted"
                    ? `${trustWords[label]}${basisSuffix(basisOfAll(convertedBases))}`
                    : trustWords[label],
                ),
            ),
          ),
  ];
};

type Figure = Answered["figures"][number];

/** An id cut to its head and tail for reading; the whole ids stay in the title. Formatting, not computing. */
const shortId = (id: string): string => (id.length > 14 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id);

/**
 * The bases a money figure covers, in story 63's words (story 101, REQ-596): `billed` as is, `list-price equivalent`
 * as `basisWords` says it, joined with " and ": "billed and list-price equivalent: subscription".
 */
const basesInWords = (bases: NonNullable<Figure["bases"]>): string =>
  bases.map((basis) => (basis === "billed" ? "billed" : basisWords[basis])).join(" and ");

/**
 * Beside a money figure: the price lists and the bases it covers, as the export sent them (story 101, REQ-596). A
 * figure without price lists (a count, a token sum, one recorded before story 101) gets nothing.
 */
const figureBasis = (h: H, figure: Figure) => {
  const lists = figure.priceListVersionIds;
  if (lists === undefined || lists.length === 0) return null;
  const listWords = `price ${lists.length === 1 ? "list" : "lists"} ${lists.map(shortId).join(", ")}`;
  const bases = figure.bases === undefined || figure.bases.length === 0 ? "" : `, ${basesInWords(figure.bases)}`;
  return h.span
    .class("small muted")
    .attrs({ "data-figure-basis": "", title: `price ${lists.length === 1 ? "list" : "lists"} ${lists.join(", ")}` })
    .children(`${listWords}${bases}`);
};

/**
 * The kernel's figures: each entry of `figures`, its value and name, with its trust mark and the label's word; a money
 * figure with its price lists and bases beside it.
 */
const figuresOf = (h: H, figures: Answered["figures"]) =>
  figures.length === 0
    ? null
    : h.p.class("answer-figures").children(
        figures.flatMap((figure) => [
          LabelledNumber(h, {
            ...countNumber(figure.value),
            text: `${countNumber(figure.value).text} ${figure.name}`,
            word: true,
          }),
          figureBasis(h, figure),
        ]),
      );

/** The model's part: its text as sent, one text node, then the rows it cites, each a link to its row. */
const interpretation = (
  h: H,
  questionId: string,
  rows: ReadonlyArray<AnswerRow>,
  interp: NonNullable<Answered["interpretation"]>,
) => {
  const cites = interp.citedRowIds.flatMap((rowId) => {
    const index = rows.findIndex((row) => row.rowId === rowId);
    return index === -1 ? [] : [{ rowId, n: String(index + 1) }];
  });
  return h.section
    .class("interp")
    .attr("aria-label", "A model's interpretation")
    .children(
      h.p
        .class("interp-label")
        .children(h.b.children("A model's interpretation"), h.span.children("not a measurement")),
      h.p.class("interp-text").children(interp.text),
      cites.length === 0
        ? null
        : h.p.class("small muted").children(
            "Rests on rows ",
            cites.map(({ rowId, n }) =>
              h.a
                .key(rowId)
                .class("cite")
                .attrs({ href: `#${rowAnchor(questionId, rowId)}`, title: `Row ${n}` })
                .children(n),
            ),
          ),
    );
};

const answeredCard = (h: H, props: CardProps, answer: AnswerExport, result: Answered, cost: QuestionCost | null) => {
  const words = surfaceWords[props.surface];
  const lookup = h.p
    .class("small muted answer-lookup")
    .children(lookedUp(result.query, props.surface, props.anchorDate));
  if (result.rows.length === 0) {
    // Nothing to interpret: no model text, even if one was sent.
    return h.article
      .class("card")
      .attrs({ "data-card": "answer", "data-tone": "neutral", "data-state": "none" })
      .children(
        statusHead(h, props, [icon(h, "inbox"), "No rows found"]),
        h.div.class("card-body").children(lookup, figuresOf(h, result.figures)),
        costFoot(h, props, cost),
      );
  }
  return h.article
    .class("card")
    .attrs({ "data-card": "answer", "data-state": result.interpretation === undefined ? "rows-only" : "answered" })
    .children(
      cardHead(h, props),
      h.div.class("card-body answer").children(
        h.section
          .class("answer-rows")
          .attr("aria-label", words.part)
          .children(
            h.p.class("subhead").children(words.part),
            lookup,
            figuresOf(h, result.figures),
            ...(rowsTable(h, props, answer.questionId, result.rows) as Array<never>),
          ),
        result.interpretation === undefined
          ? h.div
              .class("banner")
              .attrs({ "data-tone": "neutral", role: "status" })
              .children(
                cardIcon(h, "shield"),
                h.span.children("No interpretation this time. The rows above are what the record holds."),
              )
          : interpretation(h, answer.questionId, result.rows, result.interpretation),
      ),
      costFoot(h, props, cost),
    );
};

// COMPONENT

export const AnswerCardNoDeps = Html.component({
  name: "AnswerCard",
  props: Schema.Struct({
    outcome: AskedOutcome,
    /** The question as asked: "Ask again" sends it as a new question. */
    text: Schema.String,
    surface: AskSurface,
    /** The time of the ask, as the surface writes it. */
    time: Schema.String,
    /** The anchor of the working days, for the lookup's words; without it a day is written by its number. */
    anchorDate: Schema.NullOr(Schema.String),
    /** The daily question limit, as the session export sent it; `null` when it sent none. */
    questionsPerDay: Schema.NullOr(Schema.Number),
  }),
  model: CardModel,
  message: CardMessage,
  events: CardEvents,
  queries: {
    answer: {
      query: AnswerQuery,
      args: ({ props, model }) =>
        props.outcome._tag === "Sent" && model.settled === null ? { questionId: props.outcome.questionId } : undefined,
      onChange: (result) =>
        AsyncResult.isSuccess(result) && result.value._tag === "Settled"
          ? CardMessage.SettledAnswer({ answer: result.value.answer })
          : undefined,
    },
    // The operator's card only: the employee's card never reads energy (AD-21 rule 8, EXPERIENCE.md).
    cost: {
      query: QuestionCostQuery,
      args: ({ props, model }) =>
        props.surface === "operator" && props.outcome._tag === "Sent" && !model.costFinal
          ? { questionId: props.outcome.questionId }
          : undefined,
      onChange: (result) =>
        AsyncResult.isSuccess(result) && result.value !== null
          ? CardMessage.FoundCost({ cost: result.value })
          : undefined,
    },
  },
}).make({
  init: () => ({ settled: null, cost: null, costFinal: false, againFailed: null }),
  update: {
    SettledAnswer: ($, { answer }) => $.evolve({ settled: answer }),
    // A row read once the answer is recorded is the question's whole cost; one read before may still grow.
    FoundCost: ($, { cost }) => $.evolve({ cost, costFinal: $.model.settled !== null }),
    ClickedAskAgain: ($) =>
      $.evolve({ againFailed: null }).run(
        SendQuestion.make({ text: $.props.text }).pipe(
          Command.map((outcome) => CardMessage.CompletedAskAgain({ outcome })),
        ),
      ),
    CompletedAskAgain: ($, { outcome }) => {
      const entry = askedOf($.props.text, outcome);
      return entry === undefined
        ? $.evolve({ againFailed: outcome._tag === "FailedQuestion" ? outcome.failure : Failure.Unexpected() })
        : $.emit(CardEvents.Asked({ entry }));
    },
    // The export is read again; the question is never sent again from here.
    ClickedTryAgain: ($) => $.run(RefetchExports.make()),
  },
  view: (h, model) => {
    const props = h.props;
    const sending = h.isRunning(SendQuestion);
    if (props.outcome._tag === "Refused") return refusedCard(h, props, props.outcome.refusal, model, sending);
    const query = h.queries.answer;
    const settled =
      model.settled ?? (AsyncResult.isSuccess(query) && query.value._tag === "Settled" ? query.value.answer : null);
    if (settled !== null) {
      return settled.result._tag === "Refused"
        ? refusedCard(h, props, settled.result.refusal, model, sending)
        : answeredCard(h, props, settled, settled.result, model.cost);
    }
    return AsyncResult.isFailure(query) ? unavailableCard(h) : pendingCard(h, props);
  },
});

/**
 * One question of a thread: the person's own message, then its answer card. The card's "Ask again" reaches the
 * thread as `onAsked`.
 */
export const QuestionEntry = <M>(
  h: Html.H<M>,
  options: Readonly<{
    key: string;
    entry: AskedQuestion;
    surface: AskSurface;
    anchorDate: string | null;
    questionsPerDay: number | null;
    onAsked: (entry: AskedQuestion) => M;
  }>,
) =>
  // One box per entry, laid out as part of the thread (`display: contents`): the message and the card are its items.
  h.div
    .key(options.key)
    .class("question-entry")
    .style({ display: "contents" })
    .children(
      QuestionMessage(h, options.entry, options.surface),
      AnswerCardNoDeps(h, {
        key: options.key,
        props: {
          outcome: options.entry.outcome,
          text: options.entry.text,
          surface: options.surface,
          time: timeText(options.entry.at, options.surface),
          questionsPerDay: options.questionsPerDay,
          anchorDate: options.anchorDate,
        },
        onEmit: { Asked: ({ entry }) => options.onAsked(entry) },
      }),
    );
