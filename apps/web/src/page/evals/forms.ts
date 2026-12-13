/**
 * The evals screen's two forms (story 55, REQ-241, REQ-251, INV-11, INV-17), each a child component that sends exactly
 * one in message and tells the page how it ended. Each is closed to a second press while its send is in flight, and
 * keeps its text when the kernel refuses it. Nothing is optimistic: the page refetches the exports, and the screen
 * changes only when the refetched export says so.
 *
 * - `SignForm`, one per promotion awaiting a signature: "Why you sign", required; "Sign promotion" sends one `Review`.
 *   The signer is the session's principal (INV-11). A `SignerIsPublisher` refusal is the page's: it replaces the form
 *   with the producer's sentence. A promotion no longer awaiting a signature, or not found, is an error line, and the
 *   page refetches.
 * - `RequestForm`, the composer at the foot: a version and why; "Request promotion" sends one `RequestPromotion`.
 */
import { PromotionId } from "@kernel/domain/ids";
import { Schema } from "effect";
import { Component, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { failureCopy } from "../../api/failure.js";
import { textareaField } from "../../ui/kit/textarea.js";
import { icon } from "../../ui/shell.js";
import {
  RequestPromotion,
  requestMessageFields,
  type SendOutcome,
  SignPromotion,
  signMessageFields,
  versionIdOf,
} from "./queries.js";

const WHY_MISSING = "Write why. It is recorded as written.";

// THE SIGN FORM

export const SignFormMessage = UiSchema.TaggedEnum({
  ChangedWhy: { value: Schema.String },
  SubmittedSign: {},
  ...signMessageFields,
});
export type SignFormMessage = typeof SignFormMessage.Type;

/** What the sign form tells the page. */
export const SignFormEvents = UiSchema.TaggedEnum({ Signed: {}, SignerIsPublisher: {}, Stale: {} });

export const SignFormModel = Schema.Struct({
  why: Schema.String,
  tried: Schema.Boolean,
  sending: Schema.Boolean,
  /** The last send's error line; `null` when there is none. */
  error: Schema.NullOr(Schema.String),
});

const signRefs = { why: Html.ref("SignForm.why", "textarea") } as const;

/** The words of an outcome that did not record the signature. */
const signErrorOf = (outcome: Exclude<SendOutcome, { _tag: "Sent" }>): string => {
  if (outcome._tag === "Failed") return `Not signed. ${failureCopy(outcome.failure)}`;
  switch (outcome.reason) {
    case "notAwaiting":
      return "Not signed. The promotion no longer waits for a signature.";
    case "notFound":
      return "Not signed. The kernel has no such promotion.";
    case "publisher":
      return "Not signed. You published this version. A different operator must sign it.";
    default:
      return "Not signed. The kernel refused the signature.";
  }
};

export const SignForm = Html.component({
  name: "SignForm",
  props: Schema.Struct({
    promotionId: Schema.String,
    /**
     * This screen recorded a signature of the promotion: the form stays closed until the refetched export drops it.
     * Held by the page, so a redraw of the form keeps it.
     */
    sent: Schema.Boolean,
  }),
  model: SignFormModel,
  message: SignFormMessage,
  events: SignFormEvents,
}).make({
  init: () => ({ why: "", tried: false, sending: false, error: null }),
  update: {
    ChangedWhy: ($, { value }) => ($.model.sending || $.props.sent ? $.model : $.evolve({ why: value })),
    SubmittedSign: ($) => {
      if ($.model.sending || $.props.sent) return $.model;
      if ($.model.why.trim() === "") {
        return $.evolve({ tried: true }).run(HtmlCommand.focus(signRefs.why, () => Component.noop));
      }
      return $.evolve({ tried: true, sending: true, error: null }).run(
        SignPromotion.make({ promotionId: PromotionId.make($.props.promotionId), note: $.model.why }),
      );
    },
    SettledSign: ($, { outcome }) => {
      if (outcome._tag === "Sent") return $.evolve({ sending: false }).emit(SignFormEvents.Signed());
      if (outcome._tag === "Refused" && outcome.reason === "publisher") {
        return $.evolve({ sending: false }).emit(SignFormEvents.SignerIsPublisher());
      }
      const error = signErrorOf(outcome);
      if (outcome._tag === "Refused" && (outcome.reason === "notAwaiting" || outcome.reason === "notFound")) {
        return $.evolve({ sending: false, error }).emit(SignFormEvents.Stale());
      }
      return $.evolve({ sending: false, error });
    },
  },
  view: (h, model) => {
    const missing = model.tried && model.why.trim() === "";
    const off = model.sending || h.props.sent;
    const whyId = h.id("why");
    return h.form
      .class("stack")
      .attrs({ "aria-label": "Sign the promotion", novalidate: "" })
      .style({ inlineSize: "100%" })
      .on("submit", SignFormMessage.SubmittedSign())
      .children(
        model.error === null ? null : h.p.class("composer-error").attr("role", "alert").children(model.error),
        h.p
          .class("reason")
          .children(
            "Signing makes this version the live student version at once. A kind it did not pass is not earned.",
          ),
        textareaField(h, {
          id: whyId,
          label: "Why you sign",
          value: model.why,
          ref: signRefs.why,
          disabled: off,
          error: missing ? { id: `${whyId}-error`, text: WHY_MISSING } : undefined,
          hint: { id: `${whyId}-hint`, text: "Required. Recorded as written, with your name and the time." },
          onInput: (value) => SignFormMessage.ChangedWhy({ value }),
        }).style({ maxInlineSize: "40rem" }),
        h.div.class("row").children(
          h.button
            .class("btn")
            .attrs({ type: "submit", "aria-busy": model.sending ? "true" : undefined })
            .disabled(off)
            .children(icon(h, "pen"), model.sending ? "Signing" : "Sign promotion"),
        ),
        h.props.sent
          ? h.p
              .class("small muted")
              .children("Your signature is recorded. The card changes when the evals are read again.")
          : null,
      );
  },
});

// THE REQUEST FORM

export const VersionChoice = Schema.Struct({ id: Schema.String, label: Schema.String });
export type VersionChoice = typeof VersionChoice.Type;

export const RequestFormMessage = UiSchema.TaggedEnum({
  ChosenVersion: { value: Schema.String },
  ChangedWhy: { value: Schema.String },
  SubmittedRequest: {},
  ...requestMessageFields,
});
export type RequestFormMessage = typeof RequestFormMessage.Type;

/** What the request form tells the page: the request is recorded. */
export const RequestFormEvents = UiSchema.TaggedEnum({ Requested: {} });

export const RequestFormModel = Schema.Struct({
  version: Schema.String,
  why: Schema.String,
  tried: Schema.Boolean,
  sending: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
});

const requestRefs = {
  version: Html.ref("RequestForm.version", "select"),
  why: Html.ref("RequestForm.why", "input"),
} as const;

const requestErrorOf = (outcome: Exclude<SendOutcome, { _tag: "Sent" }>): string => {
  if (outcome._tag === "Failed") return `Not requested: ${failureCopy(outcome.failure)}`;
  return outcome.reason === "valueRefused"
    ? "Not requested: the version is unknown, is the live one, or was published by the bootstrap."
    : "Not requested: the kernel refused the request.";
};

const emptyRequest = { version: "", why: "", tried: false, sending: false, error: null };

export const RequestForm = Html.component({
  name: "RequestForm",
  props: Schema.Struct({
    /** The versions a person may name, newest first. */
    versions: Schema.Array(VersionChoice),
    /** The exports are not read: the form is drawn but closed. */
    off: Schema.Boolean,
  }),
  model: RequestFormModel,
  message: RequestFormMessage,
  events: RequestFormEvents,
}).make({
  init: () => emptyRequest,
  update: {
    ChosenVersion: ($, { value }) => ($.model.sending ? $.model : $.evolve({ version: value })),
    ChangedWhy: ($, { value }) => ($.model.sending ? $.model : $.evolve({ why: value })),
    SubmittedRequest: ($) => {
      if ($.model.sending || $.props.off) return $.model;
      const { version, why } = $.model;
      if (version === "") {
        return $.evolve({ tried: true }).run(HtmlCommand.focus(requestRefs.version, () => Component.noop));
      }
      if (why.trim() === "") {
        return $.evolve({ tried: true }).run(HtmlCommand.focus(requestRefs.why, () => Component.noop));
      }
      return $.evolve({ tried: true, sending: true, error: null }).run(
        RequestPromotion.make({ message: { _tag: "RequestPromotion", bundleVersionId: versionIdOf(version), why } }),
      );
    },
    SettledRequest: ($, { outcome }) =>
      outcome._tag === "Sent"
        ? $.set(emptyRequest).emit(RequestFormEvents.Requested())
        : $.evolve({ sending: false, error: requestErrorOf(outcome) }),
  },
  view: (h, model) => {
    const off = h.props.off || model.sending;
    const versionMissing = model.tried && model.version === "";
    const whyMissing = model.tried && !versionMissing && model.why.trim() === "";
    const versionId = h.id("version");
    const whyId = h.id("why");
    return h.footer
      .class("composer")
      .attr("style", "position:sticky;inset-block-end:0;--thread-w:1120px")
      .children(
        h.form
          .class("composer-inner")
          .attrs({ "aria-label": "Promotion request", novalidate: "" })
          .on("submit", RequestFormMessage.SubmittedRequest())
          .children(
            model.error === null ? null : h.p.class("composer-error").attr("role", "alert").children(model.error),
            h.label.class("field-label").attr("for", versionId).children("Request a promotion"),
            h.select
              .class("select select--inline")
              .ref(requestRefs.version)
              .attrs({
                id: versionId,
                required: "",
                "aria-invalid": versionMissing ? "true" : undefined,
                "aria-describedby": versionMissing ? `${versionId}-error` : undefined,
              })
              .disabled(off)
              .value(model.version)
              .on("change", ({ value }) => RequestFormMessage.ChosenVersion({ value }))
              .children(
                h.option.attr("value", "").children("Choose a version"),
                h.props.versions.map((choice) =>
                  h.option.key(choice.id).attr("value", choice.id).children(choice.label),
                ),
              ),
            h.label.class("sr").attr("for", whyId).children("Why you request it"),
            h.input
              .class("input")
              .ref(requestRefs.why)
              .attrs({
                id: whyId,
                type: "text",
                autocomplete: "off",
                placeholder: "Why you request it",
                required: "",
                "aria-invalid": whyMissing ? "true" : undefined,
                "aria-describedby": whyMissing ? `${whyId}-error` : undefined,
              })
              .style({ flex: "1 1 14rem", inlineSize: "auto", minInlineSize: "0" })
              .disabled(off)
              .value(model.why)
              .on("input", ({ value }) => RequestFormMessage.ChangedWhy({ value })),
            h.button
              .class("btn")
              .attrs({ type: "submit", "aria-busy": model.sending ? "true" : undefined })
              .disabled(off)
              .children(model.sending ? "Requesting" : "Request promotion"),
            h.span.class("composer-hint hide-phone").children("Sends an operator change. It starts the replay."),
            versionMissing
              ? h.p
                  .class("composer-error")
                  .attrs({ id: `${versionId}-error`, role: "alert" })
                  .children("Choose a version.")
              : null,
            whyMissing
              ? h.p
                  .class("composer-error")
                  .attrs({ id: `${whyId}-error`, role: "alert" })
                  .children(WHY_MISSING)
              : null,
          ),
      );
  },
});
