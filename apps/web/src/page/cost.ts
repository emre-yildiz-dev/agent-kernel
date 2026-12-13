/**
 * Cost (story 45, REQ-243, REQ-250, REQ-479, INV-9, INV-20), mockup 05: what one working day's calls cost, as the
 * `cost` export sends it, and the analyst's questions of that day, as the `energy` export's `perQuestion` sends them.
 *
 * The page holds only the operator's choice of working day in its Model; until there is one, the day shown is the
 * session's working day, so a day advance moves an unchosen page along. Both queries take the day shown as their args, so moving the select asks both exports again for `fromDay=d&toDay=d`. The select sits above every state,
 * so it stays usable while loading, when empty and after a failure. Cards in order: calls and runs, analyst
 * questions, budget stops, calls without a provider report, price lists.
 *
 * The page sends nothing and opens no stream: the root's update stream refetches both queries (`RecordExports`), and
 * "Try again" runs the same `RefetchExports`.
 */
import { Layer, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { RefetchExports } from "../refresh.js";
import { CostQuery, QuestionCostQuery } from "./cost/queries.js";
import {
  budgetStopsCard,
  callsCard,
  couldNotLoad,
  daysUpTo,
  isEmptyDay,
  loadingCost,
  noCalls,
  priceListsCard,
  questionsCard,
  unreportedCard,
  viewHead,
} from "./cost/view.js";

// MODEL

export const CostModel = Schema.Struct({
  /** The working day the operator chose; none until the select is moved. */
  chosen: Schema.NullOr(Schema.Int),
});
export type CostModel = typeof CostModel.Type;

// MESSAGES

export const CostMessage = UiSchema.TaggedEnum({
  ChangedDay: { value: Schema.String },
  ClickedTryAgain: {},
});
export type CostMessage = typeof CostMessage.Type;

/** The day shown: the operator's choice, else the session's working day. */
const dayShown = (model: CostModel, props: { readonly workingDay: number }): number => model.chosen ?? props.workingDay;

// COMPONENT

export const CostPageNoDeps = Html.component({
  name: "CostPage",
  props: Schema.Struct({
    /** The session's date of working day 1, for each working day's date. */
    anchorDate: Schema.String,
    /** The session's working day: the day shown first, and the newest the select offers. */
    workingDay: Schema.Int,
  }),
  model: CostModel,
  message: CostMessage,
  queries: {
    cost: { query: CostQuery, args: ({ model, props }) => ({ day: dayShown(model, props) }), dropPrevious: true },
    questions: {
      query: QuestionCostQuery,
      args: ({ model, props }) => ({ day: dayShown(model, props) }),
      dropPrevious: true,
    },
  },
}).make({
  init: () => ({ chosen: null }),
  update: {
    ChangedDay: ($, { value }) => {
      const day = Number(value);
      return Number.isSafeInteger(day) && day >= 0 ? $.evolve({ chosen: day }) : $.model;
    },
    ClickedTryAgain: ($) => $.run(RefetchExports.make()),
  },
  view: (h, model) => {
    const { anchorDate, workingDay } = h.props;
    const day = dayShown(model, h.props);
    const head = viewHead(h, {
      day,
      days: daysUpTo(workingDay),
      anchorDate,
      onChangeDay: (value) => CostMessage.ChangedDay({ value }),
    });
    const questions = h.queries.questions;
    const content = AsyncResult.match(h.queries.cost, {
      onInitial: () => loadingCost(h),
      onFailure: () => couldNotLoad(h, CostMessage.ClickedTryAgain()),
      onSuccess: ({ value }) =>
        // A day with nothing metered waits for its questions before it says it is empty.
        isEmptyDay(value, []) && AsyncResult.isInitial(questions)
          ? loadingCost(h)
          : isEmptyDay(value, AsyncResult.isSuccess(questions) ? questions.value : undefined)
            ? noCalls(h)
            : [
                callsCard(h, value.rows, anchorDate, day),
                questionsCard(h, questions, { anchorDate, day, onRetry: CostMessage.ClickedTryAgain() }),
                budgetStopsCard(h, value.budgetStops, anchorDate, day),
                unreportedCard(h, value.unreportedCalls, anchorDate, day),
                priceListsCard(h, value.rows),
              ],
    });
    return h.div.class("thread thread--wide").attr("data-day", String(day)).children(head, content);
  },
});

/** The page with its queries and the refetch. What they need is left open: `ApiClient`, the root's. */
export const CostPage = CostPageNoDeps.pipe(
  Component.provide(Layer.mergeAll(CostQuery.layer, QuestionCostQuery.layer, RefetchExports.layer)),
);
