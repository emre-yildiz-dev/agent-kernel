/**
 * The finance queue's view (story 43, REQ-243, REQ-247, REQ-328, AD-16, AD-20), mockup 02, in the classes of
 * `kernel.css`: the view head (title, count, progress, lede), the queue item (the image left, the verdict form right),
 * and the empty, judged, loading and could-not-load states.
 *
 * - `VerdictForm` is the screen's composer: the empty blind form that sends one `FinanceVerdict`. The page keys it by
 *   the row's job, so a new row is a new, empty form. It is closed (disabled, with its reason in words) until the
 *   image has loaded, while its verdict is in flight, and once the verdict is recorded or refused, until the export
 *   drops the row: nothing on the screen moves before the export says so.
 * - The count is the two counted numbers of the day as sent, each with its trust mark; the screen adds no figure. The
 *   progress bar's width is a style drawn from them, not a shown figure. When the day's draw passed the queue capacity,
 *   the head says by how much, as sent (`excess`); without the key it says nothing.
 * - Nothing about the receipt is shown but its image: no job id, image id, choice-set key, decision or stratum, in
 *   text or in an attribute. There is no question field: finance has no question (REQ-328).
 */
import type { LabelledCount } from "@kernel/domain/numbers";
import { Schema } from "effect";
import type { AsyncResult } from "effect/reactivity";
import { Component, UiSchema, type View } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { Failure, failureCopy } from "../../api/failure.js";
import { selectField } from "../../ui/kit/select.js";
import { textareaField } from "../../ui/kit/textarea.js";
import { countNumber, LabelledNumber } from "../../ui/labelledNumber.js";
import { banner, icon } from "../../ui/shell.js";
import { workingDayText } from "../../ui/workingDay.js";
import { Choices, completeOf, Draft, emptyDraft, type FieldName, missingOf, missingWords } from "./form.js";
import { type FinanceQueueDay, SendVerdict, sendVerdictMessageFields, Verdict } from "./queries.js";

// THE VERDICT FORM

const TextField = Schema.Literals(["band", "clause", "category", "reason"]);

export const VerdictFormMessage = UiSchema.TaggedEnum({
  ChosenVerdict: { verdict: Verdict },
  /** An arrow key in the segmented choice: the other verdict is chosen and takes the focus. */
  MovedVerdict: { verdict: Verdict },
  ChangedField: { name: TextField, value: Schema.String },
  SubmittedForm: {},
  ...sendVerdictMessageFields,
});
export type VerdictFormMessage = typeof VerdictFormMessage.Type;

/** What the form tells the page: its verdict was recorded, or a colleague's was recorded first. */
export const VerdictFormEvents = UiSchema.TaggedEnum({ Recorded: {}, JudgedByColleague: {} });

export const VerdictFormModel = Schema.Struct({
  draft: Draft,
  /** A submit was tried: missing answers show their line. */
  tried: Schema.Boolean,
  sending: Schema.Boolean,
  /** The last send did not reach the kernel, or was not understood. */
  failure: Schema.NullOr(Failure),
});
export type VerdictFormModel = typeof VerdictFormModel.Type;

/** Why the form is closed, in words; `null` while it is open. */
export const ClosedReason = Schema.NullOr(Schema.Literals(["image", "recorded", "refused"]));
export type ClosedReason = typeof ClosedReason.Type;

const closedWords: { readonly [R in NonNullable<ClosedReason>]: string } = {
  image: "You judge from the image. The form opens when the image has loaded.",
  recorded: "Your verdict is recorded. The next receipt opens when the queue is read again.",
  refused: "Your verdict was not recorded. The next receipt opens when the queue is read again.",
};

const refs = {
  verdict: Html.ref("VerdictForm.verdict", "button"),
  reject: Html.ref("VerdictForm.reject", "button"),
  band: Html.ref("VerdictForm.band", "select"),
  clause: Html.ref("VerdictForm.clause", "select"),
  category: Html.ref("VerdictForm.category", "select"),
  reason: Html.ref("VerdictForm.reason", "textarea"),
} as const;

/** Moves the focus to the first missing answer (EXPERIENCE.md, "Field invalid"). */
const focusOn = (name: FieldName) => {
  const done = () => Component.noop;
  switch (name) {
    case "verdict":
      return HtmlCommand.focus(refs.verdict, done);
    case "reason":
      return HtmlCommand.focus(refs.reason, done);
    default:
      return HtmlCommand.focus(refs[name], done);
  }
};

const selectWords = {
  band: { label: "Amount band", placeholder: "Choose a band" },
  clause: { label: "Policy clause", placeholder: "Choose a clause" },
  category: { label: "Category", placeholder: "Choose a category" },
} as const;

export const VerdictForm = Html.component({
  name: "VerdictForm",
  props: Schema.Struct({
    /** The job whose image is shown: the verdict is bound to it. */
    jobId: Schema.String,
    choices: Choices,
    closed: ClosedReason,
  }),
  model: VerdictFormModel,
  message: VerdictFormMessage,
  events: VerdictFormEvents,
}).make({
  init: () => ({ draft: emptyDraft, tried: false, sending: false, failure: null }),
  update: {
    ChosenVerdict: ($, { verdict }) => $.evolve({ draft: { ...$.model.draft, verdict } }),
    MovedVerdict: ($, { verdict }) =>
      $.evolve({ draft: { ...$.model.draft, verdict } }).run(
        HtmlCommand.focus(verdict === "accept" ? refs.verdict : refs.reject, () => Component.noop),
      ),
    ChangedField: ($, { name, value }) => $.evolve({ draft: { ...$.model.draft, [name]: value } }),
    SubmittedForm: ($) => {
      if ($.model.sending || $.props.closed !== null) return $.model;
      const [first] = missingOf($.model.draft);
      if (first !== undefined) {
        return $.evolve({ tried: true }).run(focusOn(first));
      }
      const complete = completeOf($.model.draft);
      if (complete._tag === "None") return $.model;
      return $.evolve({ tried: true, sending: true, failure: null }).run(
        SendVerdict.make({ jobId: $.props.jobId as never, ...complete.value }),
      );
    },
    SucceededSendVerdict: ($) => $.evolve({ sending: false }).emit(VerdictFormEvents.Recorded()),
    FailedSendVerdict: ($, { reason }) =>
      reason._tag === "JudgedByColleague"
        ? $.evolve({ sending: false }).emit(VerdictFormEvents.JudgedByColleague())
        : $.evolve({ sending: false, failure: reason.failure }),
  },
  view: (h, model) => {
    const closed = h.props.closed;
    const off = closed !== null || model.sending;
    const missing = new Set<FieldName>(model.tried ? missingOf(model.draft) : []);
    const errorLine = (name: FieldName) =>
      missing.has(name)
        ? h.p
            .class("field-error")
            .attrs({ id: h.id(`${name}-error`), role: "alert" })
            .children(missingWords[name])
        : null;
    const invalid = (name: FieldName) => (missing.has(name) ? "true" : undefined);

    // A radio group: Tab reaches the chosen verdict (or the first), the arrow keys move between the two.
    const tabStop: Verdict = model.draft.verdict === "reject" ? "reject" : "accept";
    const seg = (verdict: Verdict, label: string, tone: "accept" | "reject", path: string) => {
      const other: Verdict = verdict === "accept" ? "reject" : "accept";
      const button = h.button
        .class("seg-item")
        .attrs({
          type: "button",
          role: "radio",
          "aria-checked": model.draft.verdict === verdict ? "true" : "false",
          "data-tone": tone,
          tabindex: verdict === tabStop ? "0" : "-1",
        })
        .disabled(off)
        .on("click", VerdictFormMessage.ChosenVerdict({ verdict }))
        .on(
          "keydown",
          ({ key }) =>
            ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(key)
              ? VerdictFormMessage.MovedVerdict({ verdict: other })
              : undefined,
          { preventDefault: true },
        )
        .children(
          h.svg.class("icon").attrs({ viewBox: "0 0 24 24", "aria-hidden": "true" }).children(h.path.attr("d", path)),
          label,
        );
      return verdict === "accept" ? button.ref(refs.verdict) : button.ref(refs.reject);
    };

    const errorOf = (name: FieldName) =>
      missing.has(name) ? { id: h.id(`${name}-error`), text: missingWords[name] } : undefined;
    const select = (name: "band" | "clause" | "category", options: Choices["bands"]) =>
      selectField(h, {
        id: h.id(name),
        label: selectWords[name].label,
        value: model.draft[name],
        placeholder: selectWords[name].placeholder,
        options,
        ref: refs[name],
        disabled: off,
        error: errorOf(name),
        onChange: (value) => VerdictFormMessage.ChangedField({ name, value }),
      });

    return h.form
      .class("stack")
      .attrs({ "aria-label": "Your verdict on this receipt", novalidate: "" })
      .on("submit", VerdictFormMessage.SubmittedForm())
      .children(
        model.failure === null
          ? null
          : h.p
              .class("field-error")
              .attr("role", "alert")
              .children(
                `Not recorded. ${model.failure._tag === "Offline" ? "The server could not be reached. Check the connection and try again." : failureCopy(model.failure)}`,
              ),
        h.fieldset
          .class("fieldset")
          .disabled(off)
          .children(
            h.div.class("field").children(
              h.span.class("field-label").attr("id", h.id("verdict-label")).children("Verdict"),
              h.div
                .class("seg")
                .attrs({
                  role: "radiogroup",
                  "aria-labelledby": h.id("verdict-label"),
                  "aria-required": "true",
                  "aria-invalid": invalid("verdict"),
                  "aria-describedby": missing.has("verdict") ? h.id("verdict-error") : undefined,
                })
                .children(
                  seg("accept", "Accept", "accept", "M5 12.5l4.5 4.5L19 7.5"),
                  seg("reject", "Reject", "reject", "M6.5 6.5l11 11M17.5 6.5l-11 11"),
                ),
              errorLine("verdict"),
            ),
            h.fieldset
              .class("fieldset")
              .children(
                h.legend.children("Kind you see"),
                h.div
                  .class("form-grid")
                  .children(
                    select("band", h.props.choices.bands),
                    select("clause", h.props.choices.clauses),
                    select("category", h.props.choices.categories),
                  ),
              ),
            textareaField(h, {
              id: h.id("reason"),
              label: "Reason",
              value: model.draft.reason,
              ref: refs.reason,
              disabled: off,
              error: errorOf("reason"),
              hint: { id: h.id("reason-hint"), text: "Say what on the receipt decided it." },
              onInput: (value) => VerdictFormMessage.ChangedField({ name: "reason", value }),
            }),
            h.div.class("row").children(
              h.button
                .class("btn")
                .attrs({ type: "submit", "aria-busy": model.sending ? "true" : undefined })
                .disabled(off)
                .children(model.sending ? "Recording" : "Record verdict"),
            ),
          ),
        closed === null ? null : h.p.class("small muted").children(closedWords[closed]),
      );
  },
});

// THE VIEW HEAD

const LEDE =
  "Judge each receipt from its image. The queue mixes receipts from several sources and does not say which is which.";

/** `5 of 12 judged`: the two counts as sent, each with its trust mark. */
const judgedCount = <M>(h: Html.H<M>, judged: LabelledCount, drawn: LabelledCount) =>
  h.span
    .class("view-tools")
    .children(
      LabelledNumber(h, { ...countNumber(judged), word: true }),
      " of ",
      LabelledNumber(h, { ...countNumber(drawn), word: true }),
      " judged",
    );

/** The progress bar: its values are the counts as sent; its width is a style, not a shown figure. */
const progress = <M>(h: Html.H<M>, judged: LabelledCount, drawn: LabelledCount) => {
  const pct = drawn.value === 0 ? 100 : Math.min(100, Math.round((judged.value / drawn.value) * 100));
  return h.div.class("progress").attrs({
    "data-value": "",
    role: "progressbar",
    "aria-valuenow": String(judged.value),
    "aria-valuemin": "0",
    "aria-valuemax": String(drawn.value),
    "aria-label": "Receipts judged in this day's queue",
    style: `--pct:${pct}%;flex-basis:100%`,
  });
};

/** `header.view-head`: the title, the day's count and progress when the day is known, and the lede. */
export const viewHead = <M>(
  h: Html.H<M>,
  options: Readonly<{ day?: FinanceQueueDay | undefined; anchorDate: string; lede?: boolean }>,
) =>
  h.header
    .class("view-head")
    .children(
      h.h1.class("view-title").children("Today's queue"),
      options.day === undefined
        ? null
        : [
            h.span.class("view-tools").children(workingDayText(options.anchorDate, options.day.workingDay)),
            judgedCount(h, options.day.judged, options.day.drawn),
            options.day.excess === undefined
              ? null
              : h.span
                  .class("view-tools")
                  .children(
                    LabelledNumber(h, { ...countNumber(options.day.excess), word: true }),
                    " over the queue capacity",
                  ),
            progress(h, options.day.judged, options.day.drawn),
          ],
      options.lede === false ? null : h.p.class("view-lede").children(LEDE),
    );

// STATES

/** Skeleton cards in the shape of the queue. */
export const loadingQueue = <M>(h: Html.H<M>) =>
  h.div
    .class("thread")
    .attrs({ "aria-busy": "true", "aria-label": "Loading the queue", role: "status" })
    .children(
      h.span.class("skeleton").attrs({ "data-w": "35", style: "block-size:1.3em" }),
      h.span.class("skeleton").attr("data-w", "90"),
      h.div
        .class("card")
        .children(
          h.div
            .class("card-body")
            .children(
              h.span.class("skeleton").attr("data-w", "35"),
              h.div
                .class("judge")
                .children(
                  h.span.class("skeleton").attr("style", "block-size:22rem"),
                  h.div
                    .class("stack")
                    .children(
                      h.span.class("skeleton").attr("style", "block-size:40px"),
                      h.span.class("skeleton").attr("style", "block-size:36px"),
                      h.span.class("skeleton").attr("style", "block-size:36px"),
                      h.span.class("skeleton").attr("style", "block-size:76px"),
                    ),
                ),
            ),
        ),
    );

/** No queue is drawn yet. */
export const notDrawn = <M>(h: Html.H<M>) =>
  h.div
    .class("empty")
    .children(
      icon(h, "inbox"),
      h.h2.children("No queue yet"),
      h.p.children("The queue for a working day is drawn at its day close."),
    );

/** Every drawn receipt has a verdict. */
export const allJudged = <M>(h: Html.H<M>) =>
  h.div
    .class("empty")
    .children(
      h.svg
        .class("icon")
        .attrs({ viewBox: "0 0 24 24", "aria-hidden": "true" })
        .children(h.path.attr("d", "M5 12.5l4.5 4.5L19 7.5")),
      h.h2.children("Today's queue is judged"),
      h.p.children("Every receipt has a verdict. The next queue is drawn at the next day close."),
    );

// THE QUEUE ITEM

export type ImageState = AsyncResult.AsyncResult<string, Failure> | undefined;

/** The left side: the stored image, a skeleton while it loads, or the image-error banner with "Try again". */
export const receiptImage = <M>(h: Html.H<M>, image: ImageState, onRetry: M) => {
  if (image !== undefined && image._tag === "Success") {
    return h.div
      .class("stack")
      .children(
        h.span
          .class("receipt receipt--view")
          .children(h.img.attrs({ src: image.value, alt: "The receipt image, as stored" })),
      );
  }
  if (image !== undefined && image._tag === "Failure") {
    return h.div.class("stack").children(
      banner(h, {
        tone: "reject",
        icon: "alert",
        role: "alert",
        text: "The image could not be loaded.",
        action: { label: "Try again", onPress: onRetry },
      }),
    );
  }
  return h.div
    .class("stack")
    .children(
      h.span
        .class("receipt receipt--view")
        .attrs({ "aria-busy": "true", "aria-label": "Loading the receipt image" })
        .children(h.span.class("skeleton")),
    );
};

/** `article.card[data-card=queue-item]`: no tone, since finance sees no state of the receipt. */
export const queueItem = <M, R = never>(h: Html.H<M>, left: View.Input<M, R>, right: View.Input<M, R>) =>
  h.article
    .class("card")
    .attr("data-card", "queue-item")
    .children(
      h.header.class("card-head").children(h.h2.class("card-title").children("The receipt to judge")),
      h.div.class("card-body").children(h.div.class("judge").children(left, right)),
    );
