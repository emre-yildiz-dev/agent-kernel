/**
 * The operator console's question panel (story 70, REQ-324, REQ-325, REQ-243, AD-21; mockup 03 and its shared
 * `ask-panel.html`): a head, a thread of its own and a composer of its own, beside whichever tab is open. "Ask" in the
 * app bar opens it; its own close button or Escape closes it.
 *
 * The root keeps the panel mounted while the operator is signed in and hides it when it is closed, so its thread
 * survives a change of tab, a close and a reopen, and a question in flight is not interrupted. The history lives here
 * only: the kernel is never handed an earlier question (AD-21 rule 6).
 */
import { Layer, Schema } from "effect";
import { Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { icon } from "../ui/shell.js";
import { AnswerQuery, QuestionCostQuery, SendQuestion } from "./answer.js";
import { QuestionEntry } from "./card.js";
import { QuestionFieldNoDeps } from "./field.js";
import { AskedQuestion, entryKey } from "./thread.js";

export const PanelModel = Schema.Struct({ asked: Schema.Array(AskedQuestion) });
export type PanelModel = typeof PanelModel.Type;

export const PanelMessage = UiSchema.TaggedEnum({
  Asked: { entry: AskedQuestion },
  ClickedClose: {},
  PressedEscape: {},
});
export type PanelMessage = typeof PanelMessage.Type;

export const PanelEvents = UiSchema.TaggedEnum({ Closed: {} });

const closeIcon = <M>(h: Html.H<M>) =>
  h.svg
    .class("icon")
    .attrs({ viewBox: "0 0 24 24", "aria-hidden": "true" })
    .children(h.path.attr("d", "M6.5 6.5l11 11M17.5 6.5l-11 11"));

export const QuestionPanelNoDeps = Html.component({
  name: "QuestionPanel",
  props: Schema.Struct({
    open: Schema.Boolean,
    /** The anchor of the working days, for the lookup's words. */
    anchorDate: Schema.String,
    /** The daily question limit, from the session export when it sent one. */
    questionsPerDay: Schema.NullOr(Schema.Number),
  }),
  model: PanelModel,
  message: PanelMessage,
  events: PanelEvents,
}).make({
  init: () => ({ asked: [] }),
  update: {
    Asked: ($, { entry }) => $.evolve({ asked: (asked) => [...asked, entry] }),
    ClickedClose: ($) => $.emit(PanelEvents.Closed()),
    PressedEscape: ($) => $.emit(PanelEvents.Closed()),
  },
  view: (h, model) =>
    h.aside
      .class("ask-panel")
      .attrs({ id: "ask-panel", "aria-label": "Questions about the console's records" })
      .attr("hidden", h.props.open ? undefined : "")
      .on("keydown", ({ key }) => (key === "Escape" ? PanelMessage.PressedEscape() : undefined))
      .children(
        h.header
          .class("ask-head")
          .children(
            h.h2.class("card-title").children("Questions"),
            h.span.class("muted small").children("answered from the console's records"),
            h.button
              .class("toast-close")
              .attrs({ type: "button", "aria-label": "Close the question panel" })
              .on("click", PanelMessage.ClickedClose())
              .children(closeIcon(h)),
          ),
        h.div.class("ask-main").children(
          h.div.class("thread").children(
            model.asked.length === 0
              ? // Drawn only while open: a hidden empty state is not the open screen's.
                !h.props.open
                ? null
                : h.div
                    .class("empty")
                    .children(
                      icon(h, "search"),
                      h.h3.children("Ask about the records"),
                      h.p.children(
                        "The kernel looks the rows up and counts them. A model then writes what it reads in them. Its text is an interpretation, not a measurement.",
                      ),
                    )
              : model.asked.map((entry, index) =>
                  QuestionEntry(h, {
                    key: entryKey(entry, index),
                    entry,
                    surface: "operator",
                    anchorDate: h.props.anchorDate,
                    questionsPerDay: h.props.questionsPerDay,
                    onAsked: (asked) => PanelMessage.Asked({ entry: asked }),
                  }),
                ),
          ),
        ),
        h.footer.class("composer").children(
          QuestionFieldNoDeps(h, {
            key: "ask-field",
            props: { surface: "operator" },
            onEmit: { Asked: ({ entry }) => PanelMessage.Asked({ entry }) },
          }),
          h.p
            .class("composer-hint")
            .children("Each question is answered on its own. Earlier questions are not passed along."),
        ),
      ),
});

/** The panel with its reads and its send. `ApiClient` and `RefetchExports` are left to the root. */
export const QuestionPanel = QuestionPanelNoDeps.pipe(
  Component.provide(Layer.mergeAll(AnswerQuery.layer, QuestionCostQuery.layer, SendQuestion.layer)),
);
