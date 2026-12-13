/**
 * Evals (story 55, REQ-241, REQ-243, REQ-251, REQ-403, REQ-404, REQ-521, INV-11, INV-20, INV-27), mockup 06: the
 * `evals` export as the ladder, the golden receipts, the ladder's history and one card per student version, with the
 * two sends of the screen: "Sign promotion" on each promotion awaiting a signature, and "Request promotion" in the
 * composer at the foot.
 *
 * - **Reads**: the export (`EvalsQuery`) and the settings log (story 62's `SettingsLogQuery`, for the version choices
 *   and each version's model and memory), both tagged `RecordExports`: the shell's update stream refetches them, and so
 *   does every recorded send. Nothing is optimistic: a promotion changes only when the refetched export says so.
 * - **Sends**: each action sends exactly one in message (REQ-241): a `RequestPromotion` or a `Review` of a student
 *   version. The signer and the requester are the session's principal (INV-11, INV-17).
 * - **The publisher**: the export names each version's publisher (REQ-562). On a version the session's user published,
 *   no sign form is drawn: the producer's sentence stands in its place (INV-11).
 * - **Answers**: a 202 shows a toast ("Promotion requested", "Promotion signed") and refetches. A signature refused
 *   `SignerIsPublisher` (a version whose publisher the export did not name) replaces that promotion's form with the
 *   same sentence, which stays for that promotion id. Every other refusal stays on its form's first line, with the
 *   text kept.
 *
 * Only what this screen did lives in its Model; every fetched value lives in the query results. The page has no
 * question field: the shell's panel serves questions.
 */
import { Layer, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { RefetchExports } from "../refresh.js";
import { ExpireToast, TOAST_SECONDS, Toast, toastMessageFields, toastView } from "../ui/kit/toast.js";
import { banner } from "../ui/shell.js";
import { RequestForm, SignForm } from "./evals/forms.js";
import { EvalsQuery, RequestPromotion, SignPromotion } from "./evals/queries.js";
import {
  emptyEvals,
  evalsSkeleton,
  goldenCard,
  historyCard,
  ladderCard,
  loadFailed,
  publishedBy,
  publisherNote,
  versionCard,
  versionsOf,
  viewHead,
} from "./evals/view.js";
import { SettingsLogQuery } from "./settings/queries.js";
import { shortId } from "./trace/timeline.js";

// MODEL

export const EvalsModel = Schema.Struct({
  toast: Schema.NullOr(Toast),
  /** How many toasts were raised: the next one's id. */
  toasts: Schema.Number,
  /** Promotions whose signature the kernel refused `SignerIsPublisher`: their form is replaced by the sentence. */
  publisherRefused: Schema.Array(Schema.String),
  /** Promotions this screen signed: their form stays closed until the export drops them. */
  signedHere: Schema.Array(Schema.String),
});
export type EvalsModel = typeof EvalsModel.Type;

// MESSAGES

export const EvalsMessage = UiSchema.TaggedEnum({
  ...toastMessageFields,
  Requested: {},
  Signed: { promotionId: Schema.String },
  RefusedAsPublisher: { promotionId: Schema.String },
  FoundStale: {},
  ClickedTryAgain: {},
});
export type EvalsMessage = typeof EvalsMessage.Type;

/** `Student version 01890a5d…3001`: a version as the select names it. */
const versionLabel = (id: string) => `Student version ${shortId(id)}`;

// COMPONENT

export const EvalsPageNoDeps = Html.component({
  name: "EvalsPage",
  props: Schema.Struct({
    /** The session's date of working day 1, for a working day's date. */
    anchorDate: Schema.String,
    /** The session's user: "You" where the export names them, and no sign form on a version they published. */
    userId: Schema.String,
  }),
  model: EvalsModel,
  message: EvalsMessage,
  queries: {
    evals: { query: EvalsQuery, args: () => ({}) },
    log: { query: SettingsLogQuery, args: () => ({}) },
  },
}).make({
  init: () => ({ toast: null, toasts: 0, publisherRefused: [], signedHere: [] }),
  update: {
    Requested: ($) => {
      const id = $.model.toasts + 1;
      return $.evolve({
        toast: { id, text: "Promotion requested", tone: "accept", stays: false },
        toasts: id,
      }).run(RefetchExports.make(), ExpireToast.make({ id, seconds: TOAST_SECONDS }));
    },
    Signed: ($, { promotionId }) => {
      const id = $.model.toasts + 1;
      return $.evolve({
        signedHere: [...$.model.signedHere, promotionId],
        toast: { id, text: "Promotion signed", tone: "accept", stays: false },
        toasts: id,
      }).run(RefetchExports.make(), ExpireToast.make({ id, seconds: TOAST_SECONDS }));
    },
    RefusedAsPublisher: ($, { promotionId }) =>
      $.model.publisherRefused.includes(promotionId)
        ? $.model
        : $.evolve({ publisherRefused: [...$.model.publisherRefused, promotionId] }),
    FoundStale: ($) => $.run(RefetchExports.make()),
    ExpiredToast: ($, { id }) => ($.model.toast?.id === id ? $.evolve({ toast: null }) : $.model),
    ClickedDismissToast: ($) => $.evolve({ toast: null }),
    ClickedTryAgain: ($) => $.run(RefetchExports.make()),
  },
  view: (h, model) => {
    const { anchorDate, userId } = h.props;
    const log = h.queries.log;
    const bundles = AsyncResult.isSuccess(log) ? log.value.bundles : [];

    const content = AsyncResult.match(h.queries.evals, {
      onInitial: () => evalsSkeleton(h),
      onFailure: () => loadFailed(h, EvalsMessage.ClickedTryAgain()),
      onSuccess: ({ value }) => {
        // The kernel always sends the key: an empty list is drawn like an absent one.
        const golden =
          value.golden === undefined || value.golden.length === 0 ? null : goldenCard(h, value.golden, anchorDate);
        const history =
          value.history === undefined || value.history.length === 0 ? null : historyCard(h, value.history, anchorDate);
        if (value.rows.length === 0 && value.promotions.length === 0) {
          return h.div.class("stack").attr("data-state", "empty").children(emptyEvals(h), golden, history);
        }
        return h.div
          .class("stack")
          .attr("data-state", "populated")
          .children(
            ladderCard(h, value, anchorDate),
            golden,
            history,
            h.h2.class("subhead").children("Student versions, newest last"),
            versionsOf(value).map((version) =>
              versionCard(h, {
                version,
                exported: value,
                bundle: bundles.find((bundle) => bundle.bundleVersionId === version),
                anchorDate,
                userId,
                // The publisher is never offered the form (INV-11); a 409 `SignerIsPublisher` still replaces it.
                action: (promotion) =>
                  publishedBy(value, version, userId) || model.publisherRefused.includes(promotion.promotionId)
                    ? publisherNote(h)
                    : SignForm(h, {
                        key: `sign-${promotion.promotionId}`,
                        props: {
                          promotionId: promotion.promotionId,
                          sent: model.signedHere.includes(promotion.promotionId),
                        },
                        onEmit: {
                          Signed: () => EvalsMessage.Signed({ promotionId: promotion.promotionId }),
                          SignerIsPublisher: () =>
                            EvalsMessage.RefusedAsPublisher({ promotionId: promotion.promotionId }),
                          Stale: () => EvalsMessage.FoundStale(),
                        },
                      }),
              }),
            ),
          );
      },
    });

    // Newest first in the select: the settings log lists the bundles newest last.
    const versions = [...bundles].reverse().map((bundle) => ({
      id: bundle.bundleVersionId,
      label: versionLabel(bundle.bundleVersionId),
    }));

    return h.div
      .style({ position: "relative", minBlockSize: "100%", display: "flex", flexDirection: "column" })
      .children(
        toastView(h, model.toast, { onDismiss: EvalsMessage.ClickedDismissToast() }),
        // Keyed: a toast that comes or goes before it must not redraw the forms inside it.
        h.div
          .key("thread")
          .class("thread thread--wide")
          .style({ flex: "1" })
          .children(
            viewHead(h),
            // The version choices could not be read: the composer stays closed and says why.
            AsyncResult.isFailure(log) && AsyncResult.isSuccess(h.queries.evals)
              ? banner(h, {
                  tone: "reject",
                  icon: "alert",
                  role: "alert",
                  text: "The student versions could not be loaded, so a promotion cannot be requested.",
                  action: { label: "Try again", onPress: EvalsMessage.ClickedTryAgain() },
                })
              : null,
            content,
          ),
        RequestForm(h, {
          key: "request",
          // Closed until both the export and the version choices are read.
          props: { versions, off: !AsyncResult.isSuccess(h.queries.evals) || !AsyncResult.isSuccess(log) },
          onEmit: { Requested: () => EvalsMessage.Requested() },
        }),
      );
  },
});

/** The page with its reads and Commands. What they need is left open: `ApiClient`, the root's. */
export const EvalsPage = EvalsPageNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      EvalsQuery.layer,
      SettingsLogQuery.layer,
      RequestPromotion.layer,
      SignPromotion.layer,
      RefetchExports.layer,
    ),
  ),
);
