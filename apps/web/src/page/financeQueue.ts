/**
 * Finance's queue (story 43, REQ-241, REQ-243, REQ-247, REQ-328, REQ-346, REQ-552, REQ-553, AD-16, AD-20, AD-22),
 * mockup 02: the blind queue as the `financeQueue` export sends it. The first open row's stored image beside an empty
 * verdict form that sends one `FinanceVerdict`, under a head with the day's counts as sent.
 *
 * - **Reads**: the export (`FinanceQueueQuery`, tagged `RecordExports`: the shell's update stream refetches it) and the
 *   current row's first image, once per image id (`QueueImageQuery`, untagged, never stale). "Try again" on a failed
 *   image asks for that image again; on a failed export it refetches the exports.
 * - **The send**: the form, keyed by the row's job, sends exactly one `inbox.humanVerdict`. A 202 shows the toast
 *   "Verdict recorded" and refetches the exports; a 409 (`VerdictRefused`) shows that a colleague judged the receipt
 *   first and refetches. The item leaves only when the export drops it: nothing is optimistic (EXPERIENCE.md,
 *   "Banned"). Until then its form stays closed, so a second press cannot send a second verdict.
 * - **States**: loading, not drawn (no row, no `closedThrough`), judged (no row, `closedThrough` present), could not
 *   load, image loading or failed (the form stays closed and says why), invalid, sending, sent, refused, not sent.
 *
 * Only what this screen did lives in its Model (which job's verdict it recorded or saw refused, the toast); every
 * fetched value lives in the query results. The page has no question field: finance has no question (REQ-328).
 */
import { Layer, Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { RefetchExports } from "../refresh.js";
import { afterExpiry, ExpireToast, nextToast, Toast, toastMessageFields, toastView } from "../ui/kit/toast.js";
import { banner } from "../ui/shell.js";
import { choicesOf } from "./financeQueue/form.js";
import {
  type FinanceQueueDay,
  FinanceQueueQuery,
  type FinanceQueueRow,
  QueueImageQuery,
  RetryImage,
  SendVerdict,
} from "./financeQueue/queries.js";
import {
  allJudged,
  type ClosedReason,
  loadingQueue,
  notDrawn,
  queueItem,
  receiptImage,
  VerdictForm,
  viewHead,
} from "./financeQueue/view.js";

// MODEL

export const FinanceQueueModel = Schema.Struct({
  /** The job whose verdict this screen recorded: its form stays closed until the export drops it. */
  recorded: Schema.NullOr(Schema.String),
  /** The job a colleague judged first: the banner says so until the person dismisses it or records another. */
  refused: Schema.NullOr(Schema.String),
  /** The toast "Verdict recorded", or `null` when none is shown. */
  toast: Schema.NullOr(Toast),
  /** How many toasts were raised: the next one's id. */
  toasts: Schema.Number,
});
export type FinanceQueueModel = typeof FinanceQueueModel.Type;

// THE TOAST: the kit's (story 64), shared with finance's Proposals. Finance's success toast is neutral, has no
// dismiss button and leaves after 5 s, as mockup 02 shows it.

/** How long finance's success toast is shown. */
export const FINANCE_TOAST_SECONDS = 5;

// MESSAGES

export const FinanceQueueMessage = UiSchema.TaggedEnum({
  RecordedVerdict: { jobId: Schema.String },
  RefusedVerdict: { jobId: Schema.String },
  ClickedRetryQueue: {},
  ClickedRetryImage: { imageId: Schema.String },
  ClickedDismissRefusal: {},
  ...toastMessageFields,
});
export type FinanceQueueMessage = typeof FinanceQueueMessage.Type;

// VIEW

type H = Html.H<FinanceQueueMessage>;

const couldNotLoad = (h: H) =>
  banner(h, {
    tone: "reject",
    icon: "alert",
    role: "alert",
    text: "The queue could not be loaded.",
    action: { label: "Try again", onPress: FinanceQueueMessage.ClickedRetryQueue() },
  });

const refusedBanner = (h: H) =>
  banner(h, {
    tone: "person",
    icon: "people",
    role: "alert",
    text: "A colleague recorded a verdict on that receipt while you were looking. Yours was not recorded.",
    action: { label: "Dismiss", onPress: FinanceQueueMessage.ClickedDismissRefusal() },
  });

// COMPONENT

export const FinanceQueuePageNoDeps = Html.component({
  name: "FinanceQueuePage",
  props: Schema.Struct({
    /** The session's date of working day 1, for the working day's date. */
    anchorDate: Schema.String,
  }),
  model: FinanceQueueModel,
  message: FinanceQueueMessage,
  queries: {
    queue: { query: FinanceQueueQuery, args: () => ({}) },
    image: {
      query: QueueImageQuery,
      args: ({ queries }) => {
        if (!AsyncResult.isSuccess(queries.queue)) return undefined;
        const imageId = queries.queue.value.rows[0]?.imageIds[0];
        return imageId === undefined ? undefined : { imageId };
      },
      // Another row's image is never kept while the next one loads: the form opens beside its own image only.
      dropPrevious: true,
    },
  },
}).make({
  init: () => ({ recorded: null, refused: null, toast: null, toasts: 0 }),
  update: {
    RecordedVerdict: ($, { jobId }) => {
      const raised = nextToast($.model.toasts, { text: "Verdict recorded", tone: "neutral" });
      return $.set({ recorded: jobId, refused: null, ...raised }).run(
        RefetchExports.make(),
        ExpireToast.make({ id: raised.toast.id, seconds: FINANCE_TOAST_SECONDS }),
      );
    },
    RefusedVerdict: ($, { jobId }) => $.evolve({ refused: jobId }).run(RefetchExports.make()),
    ClickedRetryQueue: ($) => $.run(RefetchExports.make()),
    ClickedRetryImage: ($, { imageId }) => $.run(RetryImage.make({ imageId: imageId as never })),
    ClickedDismissRefusal: ($) => $.evolve({ refused: null }),
    ExpiredToast: ($, { id }) => $.evolve({ toast: afterExpiry($.model.toast, id) }),
    ClickedDismissToast: ($) => $.evolve({ toast: null }),
  },
  view: (h, model) => {
    const anchorDate = h.props.anchorDate;
    const refused = model.refused === null ? null : refusedBanner(h);

    const item = (
      row: FinanceQueueRow,
      exported: Parameters<typeof choicesOf>[1],
      day: FinanceQueueDay | undefined,
    ) => {
      const image = h.queries.image;
      const imageId = row.imageIds[0];
      const left = receiptImage(h, image, FinanceQueueMessage.ClickedRetryImage({ imageId }));
      const choices = choicesOf(row, exported);
      if (Option.isNone(choices)) return queueItem(h, left, couldNotLoad(h));
      const closed: ClosedReason =
        model.recorded === row.jobId
          ? "recorded"
          : model.refused === row.jobId
            ? "refused"
            : image !== undefined && image._tag === "Success"
              ? null
              : "image";
      return queueItem(
        h,
        left,
        VerdictForm(h, {
          // Never the job id: `h.id` builds element ids from the component path, keys included (INV-16). A row
          // leaves only when it is judged, which raises its day's judged count, so this key changes whenever the
          // first row does.
          key: `${row.workingDay}:${day?.judged.value ?? 0}`,
          props: { jobId: row.jobId, choices: choices.value, closed },
          onEmit: {
            Recorded: () => FinanceQueueMessage.RecordedVerdict({ jobId: row.jobId }),
            JudgedByColleague: () => FinanceQueueMessage.RefusedVerdict({ jobId: row.jobId }),
          },
        }),
      );
    };

    const content = AsyncResult.match(h.queries.queue, {
      onInitial: () => loadingQueue(h),
      onFailure: () => h.div.class("thread").children(viewHead(h, { anchorDate, lede: false }), couldNotLoad(h)),
      onSuccess: ({ value }) => {
        const [row] = value.rows;
        const dayNumber = row?.workingDay ?? value.closedThrough;
        const day = dayNumber === undefined ? undefined : value.days.find((d) => d.workingDay === dayNumber);
        if (row === undefined) {
          return h.div
            .class("thread")
            .attr("data-state", value.closedThrough === undefined ? "not-drawn" : "judged")
            .children(
              viewHead(h, { day, anchorDate, lede: false }),
              refused,
              value.closedThrough === undefined ? notDrawn(h) : allJudged(h),
            );
        }
        return h.div
          .class("thread")
          .attr("data-state", "queue")
          .children(viewHead(h, { day, anchorDate }), refused, item(row, value, day));
      },
    });
    // One box laid out as part of the view around it, so the toast sits at the top of the view.
    return h.div.style({ display: "contents" }).children(toastView(h, model.toast), content);
  },
});

/** The page with its reads and Commands. What they need is left open: `ApiClient`, the root's. */
export const FinanceQueuePage = FinanceQueuePageNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      FinanceQueueQuery.layer,
      QueueImageQuery.layer,
      RetryImage.layer,
      SendVerdict.layer,
      RefetchExports.layer,
    ),
  ),
);
