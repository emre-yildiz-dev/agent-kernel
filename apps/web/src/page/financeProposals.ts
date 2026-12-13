/**
 * Finance's Proposals (story 61, REQ-241, REQ-243, REQ-248, REQ-328, AD-11, AD-16, AD-17, AD-20), mockup 02: the
 * precedent proposals the `memory` export lists for finance, each in a card with its kind's meter and a review form
 * that sends one `HumanVerdict` (`Review`).
 *
 * - **Read**: the `memory` export (`MemoryQuery`, tagged `RecordExports`), without a run: finance never names one.
 *   Proposals the export withholds from finance (AD-16, story 58) are not asked for in any other way.
 * - **The send**: a form sends exactly one `inbox.humanVerdict`. The reviewer is the session's principal. A 202 shows
 *   the toast "Review recorded" and refetches the exports. The card leaves only when the export drops the proposal:
 *   nothing is optimistic. Until then its form stays closed, so a second press cannot send a second review. A refusal
 *   (the proposal is gone, a colleague reviewed it first, the kind's memory is full) shows its banner and refetches;
 *   any other failure keeps the form open with what was typed.
 * - **Keys**: a card and its form are keyed by an opaque digest of the proposal's id (`keyOf`), never the id:
 *   `h.id` builds element ids from the component path, keys included. The digest is stable per proposal, so a draft
 *   or a send in flight stays with its proposal when another one leaves the list.
 *
 * The page has no question field: finance has no question (REQ-328).
 */

import { ProposalId } from "@kernel/domain/ids";
import { Layer, Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { Failure, failureCopy } from "../api/failure.js";
import { RefetchExports } from "../refresh.js";
import { textareaField } from "../ui/kit/textarea.js";
import { afterExpiry, ExpireToast, nextToast, Toast, toastMessageFields, toastView } from "../ui/kit/toast.js";
import { banner } from "../ui/shell.js";
import { FINANCE_TOAST_SECONDS } from "./financeQueue.js";
import { type MemoryExport, MemoryQuery, SendReview, sendReviewMessageFields } from "./memory/queries.js";
import { couldNotLoad, loadingProposals, nothingAwaits, proposalCard } from "./memory/view.js";

// THE REVIEW FORM

const Choice = Schema.Literals(["approve", "reject"]);
type Choice = typeof Choice.Type;

/** Why a review was refused by the kernel. */
export const Refusal = Schema.Literals(["ProposalGone", "ReviewedFirst", "AtCapacity"]);
export type Refusal = typeof Refusal.Type;

export const ReviewFormMessage = UiSchema.TaggedEnum({
  ChoseReview: { choice: Choice },
  /** An arrow key in the segmented choice: the other review is chosen and takes the focus. */
  MovedReview: { choice: Choice },
  ChangedReason: { value: Schema.String },
  SubmittedReview: {},
  ...sendReviewMessageFields,
});
export type ReviewFormMessage = typeof ReviewFormMessage.Type;

/** What the form tells the page: its review was recorded, or the kernel refused it. */
export const ReviewFormEvents = UiSchema.TaggedEnum({ Recorded: {}, Refused: { refusal: Refusal } });

export const ReviewFormModel = Schema.Struct({
  choice: Schema.Literals(["", "approve", "reject"]),
  reason: Schema.String,
  /** A submit was tried: missing answers show their line. */
  tried: Schema.Boolean,
  sending: Schema.Boolean,
  /** The last send did not reach the kernel, or was not understood. */
  failure: Schema.NullOr(Failure),
});
export type ReviewFormModel = typeof ReviewFormModel.Type;

/** Why the form is closed; `null` while it is open. */
export const ReviewClosed = Schema.NullOr(Schema.Literals(["recorded", "refused"]));
export type ReviewClosed = typeof ReviewClosed.Type;

const closedWords: { readonly [R in NonNullable<ReviewClosed>]: string } = {
  recorded: "Your review is recorded. The card leaves when the proposals are read again.",
  refused: "Your review was not recorded. The proposals are read again.",
};

const missingWords = { choice: "Choose approve or reject.", reason: "Write your reason." } as const;
type Missing = keyof typeof missingWords;

const missingOf = (model: ReviewFormModel): ReadonlyArray<Missing> => [
  ...(model.choice === "" ? (["choice"] as const) : []),
  ...(model.reason.trim() === "" ? (["reason"] as const) : []),
];

const refs = {
  approve: Html.ref("ReviewForm.approve", "button"),
  reject: Html.ref("ReviewForm.reject", "button"),
  reason: Html.ref("ReviewForm.reason", "textarea"),
} as const;

const noop = () => Component.noop;

export const ReviewForm = Html.component({
  name: "ReviewForm",
  props: Schema.Struct({
    proposalId: ProposalId,
    closed: ReviewClosed,
  }),
  model: ReviewFormModel,
  message: ReviewFormMessage,
  events: ReviewFormEvents,
}).make({
  init: () => ({ choice: "", reason: "", tried: false, sending: false, failure: null }),
  update: {
    ChoseReview: ($, { choice }) => $.evolve({ choice }),
    MovedReview: ($, { choice }) =>
      $.evolve({ choice }).run(HtmlCommand.focus(choice === "approve" ? refs.approve : refs.reject, noop)),
    ChangedReason: ($, { value }) => $.evolve({ reason: value }),
    SubmittedReview: ($) => {
      if ($.model.sending || $.props.closed !== null) return $.model;
      const [first] = missingOf($.model);
      if (first !== undefined) {
        const focus = first === "choice" ? HtmlCommand.focus(refs.approve, noop) : HtmlCommand.focus(refs.reason, noop);
        return $.evolve({ tried: true }).run(focus);
      }
      return $.evolve({ tried: true, sending: true, failure: null }).run(
        SendReview.make({
          proposalId: $.props.proposalId,
          approve: $.model.choice === "approve",
          note: $.model.reason.trim(),
        }),
      );
    },
    SucceededSendReview: ($) => $.evolve({ sending: false }).emit(ReviewFormEvents.Recorded()),
    FailedSendReview: ($, { reason }) =>
      reason._tag === "Failed"
        ? $.evolve({ sending: false, failure: reason.failure })
        : $.evolve({ sending: false }).emit(ReviewFormEvents.Refused({ refusal: reason._tag })),
  },
  view: (h, model) => {
    const closed = h.props.closed;
    const off = closed !== null || model.sending;
    const missing = new Set<Missing>(model.tried ? missingOf(model) : []);
    const errorLine = (name: Missing) =>
      missing.has(name)
        ? h.p
            .class("field-error")
            .attrs({ id: h.id(`${name}-error`), role: "alert" })
            .children(missingWords[name])
        : null;

    const tabStop: Choice = model.choice === "reject" ? "reject" : "approve";
    const seg = (choice: Choice, label: string, tone: "accept" | "reject", path: string) => {
      const other: Choice = choice === "approve" ? "reject" : "approve";
      const button = h.button
        .class("seg-item")
        .attrs({
          type: "button",
          role: "radio",
          "aria-checked": model.choice === choice ? "true" : "false",
          "data-tone": tone,
          tabindex: choice === tabStop ? "0" : "-1",
        })
        .disabled(off)
        .on("click", ReviewFormMessage.ChoseReview({ choice }))
        .on(
          "keydown",
          ({ key }) =>
            ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(key)
              ? ReviewFormMessage.MovedReview({ choice: other })
              : undefined,
          { preventDefault: true },
        )
        .children(
          h.svg.class("icon").attrs({ viewBox: "0 0 24 24", "aria-hidden": "true" }).children(h.path.attr("d", path)),
          label,
        );
      return choice === "approve" ? button.ref(refs.approve) : button.ref(refs.reject);
    };

    return h.form
      .class("stack")
      .attrs({ "aria-label": "Your review of this precedent", novalidate: "", style: "inline-size:100%" })
      .on("submit", ReviewFormMessage.SubmittedReview())
      .children(
        model.failure === null
          ? null
          : h.p
              .class("field-error")
              .attr("role", "alert")
              .children(`Not recorded. ${failureCopy(model.failure)}`),
        h.fieldset
          .class("fieldset")
          .disabled(off)
          .children(
            h.div.class("field").children(
              h.span.class("field-label").attr("id", h.id("review-label")).children("Review"),
              h.div
                .class("seg")
                .attrs({
                  role: "radiogroup",
                  "aria-labelledby": h.id("review-label"),
                  "aria-required": "true",
                  "aria-invalid": missing.has("choice") ? "true" : undefined,
                  "aria-describedby": missing.has("choice") ? h.id("choice-error") : undefined,
                })
                .children(
                  seg("approve", "Approve", "accept", "M5 12.5l4.5 4.5L19 7.5"),
                  seg("reject", "Reject", "reject", "M6.5 6.5l11 11M17.5 6.5l-11 11"),
                ),
              errorLine("choice"),
            ),
            textareaField(h, {
              id: h.id("reason"),
              label: "Reason",
              value: model.reason,
              ref: refs.reason,
              disabled: off,
              error: missing.has("reason") ? { id: h.id("reason-error"), text: missingWords.reason } : undefined,
              onInput: (value) => ReviewFormMessage.ChangedReason({ value }),
            }),
            h.div.class("row").children(
              h.button
                .class("btn")
                .attrs({ type: "submit", "aria-busy": model.sending ? "true" : undefined })
                .disabled(off)
                .children(model.sending ? "Recording" : "Record review"),
            ),
          ),
        closed === null ? null : h.p.class("small muted").children(closedWords[closed]),
      );
  },
});

// THE PAGE

/**
 * An opaque key for a proposal's card and form: FNV-1a (32 bits) of its id, in base 36, after a "p". Stable per
 * proposal, so a draft stays with its proposal when another leaves the list; never the id itself, since `h.id` builds
 * element ids from the component path, keys included.
 */
export const keyOf = (proposalId: string): string => {
  let hash = 0x811c9dc5;
  for (let at = 0; at < proposalId.length; at++) {
    hash ^= proposalId.charCodeAt(at);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `p${hash.toString(36)}`;
};

export const FinanceProposalsModel = Schema.Struct({
  /** The proposals this screen reviewed or saw refused: their forms stay closed until the export drops them. */
  done: Schema.Array(Schema.Struct({ proposalId: Schema.String, closed: Schema.Literals(["recorded", "refused"]) })),
  /** The last refusal, until dismissed or another review is recorded. */
  refusal: Schema.NullOr(Refusal),
  /** The toast "Review recorded", or `null` when none is shown. */
  toast: Schema.NullOr(Toast),
  /** How many toasts were raised: the next one's id. */
  toasts: Schema.Number,
});
export type FinanceProposalsModel = typeof FinanceProposalsModel.Type;

export const FinanceProposalsMessage = UiSchema.TaggedEnum({
  RecordedReview: { proposalId: Schema.String },
  RefusedReview: { proposalId: Schema.String, refusal: Refusal },
  ClickedRetry: {},
  ClickedDismissRefusal: {},
  ...toastMessageFields,
});
export type FinanceProposalsMessage = typeof FinanceProposalsMessage.Type;

const refusalWords: { readonly [R in Refusal]: string } = {
  ProposalGone: "This proposal no longer exists.",
  ReviewedFirst: "A colleague reviewed this proposal first. Yours was not recorded.",
  AtCapacity: "This kind's memory is full. The kernel refused the precedent and starts a distillation.",
};

const LEDE =
  "A proposal enters memory only when someone other than its producer approves it. The kernel then commits it.";

export const FinanceProposalsPageNoDeps = Html.component({
  name: "FinanceProposalsPage",
  model: FinanceProposalsModel,
  message: FinanceProposalsMessage,
  queries: { memory: { query: MemoryQuery, args: () => ({}) } },
}).make({
  init: () => ({ done: [], refusal: null, toast: null, toasts: 0 }),
  update: {
    RecordedReview: ($, { proposalId }) => {
      const raised = nextToast($.model.toasts, { text: "Review recorded", tone: "neutral" });
      return $.set({
        done: [...$.model.done, { proposalId, closed: "recorded" as const }],
        refusal: null,
        ...raised,
      }).run(RefetchExports.make(), ExpireToast.make({ id: raised.toast.id, seconds: FINANCE_TOAST_SECONDS }));
    },
    // A full kind records no review: the proposal stays listed and may still be rejected, so its form stays open.
    RefusedReview: ($, { proposalId, refusal }) =>
      $.evolve({
        done: refusal === "AtCapacity" ? $.model.done : [...$.model.done, { proposalId, closed: "refused" as const }],
        refusal,
      }).run(RefetchExports.make()),
    ClickedRetry: ($) => $.run(RefetchExports.make()),
    ClickedDismissRefusal: ($) => $.evolve({ refusal: null }),
    ExpiredToast: ($, { id }) => $.evolve({ toast: afterExpiry($.model.toast, id) }),
    ClickedDismissToast: ($) => $.evolve({ toast: null }),
  },
  view: (h, model) => {
    const head = h.header
      .class("view-head")
      .children(h.h1.class("view-title").children("Proposals awaiting review"), h.p.class("view-lede").children(LEDE));
    const refused =
      model.refusal === null
        ? null
        : banner(h, {
            tone: "person",
            icon: "people",
            role: "alert",
            text: refusalWords[model.refusal],
            action: { label: "Dismiss", onPress: FinanceProposalsMessage.ClickedDismissRefusal() },
          });
    const cardsOf = (value: MemoryExport) => {
      const proposals = value.proposals;
      if (proposals.length === 0) return nothingAwaits(h);
      return proposals.map((proposal) => {
        const closed = model.done.find((d) => d.proposalId === proposal.proposalId)?.closed ?? null;
        const key = keyOf(proposal.proposalId);
        return h.div.key(key).children(
          proposalCard(
            h,
            proposal,
            value.capacity.find((c) => c.kind === proposal.kind),
            ReviewForm(h, {
              key,
              props: { proposalId: proposal.proposalId, closed },
              onEmit: {
                Recorded: () => FinanceProposalsMessage.RecordedReview({ proposalId: proposal.proposalId }),
                Refused: ({ refusal }) =>
                  FinanceProposalsMessage.RefusedReview({ proposalId: proposal.proposalId, refusal }),
              },
            }),
          ),
        );
      });
    };
    const failedBanner = () =>
      couldNotLoad(h, "The proposals could not be loaded.", FinanceProposalsMessage.ClickedRetry());
    // A failed refetch keeps the last proposals drawn, with the same keys, so a draft or a send in flight survives;
    // the banner sits above them. Only a first read that failed shows the banner alone.
    const memory = h.queries.memory;
    const failed = AsyncResult.isFailure(memory);
    const last = AsyncResult.isSuccess(memory)
      ? Option.some(memory.value)
      : AsyncResult.isFailure(memory)
        ? Option.map(memory.previousSuccess, (previous) => previous.value)
        : Option.none();
    const content = Option.match(last, {
      onNone: () => (failed ? null : loadingProposals(h)),
      onSome: cardsOf,
    });
    return h.div.style({ display: "contents" }).children(
      toastView(h, model.toast),
      // Keyed, as the toast stack is: a toast never moves a draft into a new thread.
      h.div
        .key("thread")
        .class("thread")
        .children(head, refused, failed ? failedBanner() : null, content),
    );
  },
});

/** The page with its read and Commands. What they need is left open: `ApiClient`, the root's. */
export const FinanceProposalsPage = FinanceProposalsPageNoDeps.pipe(
  Component.provide(Layer.mergeAll(MemoryQuery.layer, SendReview.layer, RefetchExports.layer)),
);
