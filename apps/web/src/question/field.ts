/**
 * The question field (story 70, REQ-324, REQ-241, AD-21; EXPERIENCE.md, "Question field"): one line of text and the
 * button "Ask", in `form.ask-form`. Enter or "Ask" sends one `Question` through `SendQuestion` and nothing else.
 *
 * - The text is sent trimmed of surrounding whitespace; an all-blank field sends nothing.
 * - Recorded or refused at once: the field empties and emits `Asked` with the thread entry; the parent draws the
 *   person's message and the answer card.
 * - Not sent (no response, or one the API does not declare): the text stays, and `.composer-error` says why. No card.
 * - The field stays usable while an answer is worked on; only its own request disables the button.
 *
 * The view is the form alone, with its error line on its own first row (EXPERIENCE.md, "Composer"): the parent places
 * it straight inside its composer, so the phone rule `.composer-inner > .ask-form` holds.
 */
import { Schema } from "effect";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Input } from "effect/ui/kit";
import { Failure, failureCopy } from "../api/failure.js";
import { SendOutcome, SendQuestion } from "./answer.js";
import { AskedQuestion, AskSurface, askedOf } from "./thread.js";

export const FieldModel = Schema.Struct({
  text: Schema.String,
  failure: Schema.NullOr(Failure),
});
export type FieldModel = typeof FieldModel.Type;

export const FieldMessage = UiSchema.TaggedEnum({
  ChangedText: { value: Schema.String },
  SubmittedAsk: {},
  CompletedSendQuestion: { text: Schema.String, outcome: SendOutcome },
});
export type FieldMessage = typeof FieldMessage.Type;

export const FieldEvents = UiSchema.TaggedEnum({
  /** A question reached the kernel: recorded, or refused at once. */
  Asked: { entry: AskedQuestion },
});

const words = {
  employee: { id: "chat-ask", label: "Ask about your receipts", button: "btn btn--secondary btn--lg" },
  operator: { id: "ask-input", label: "Ask about the console's records", button: "btn" },
} as const;

export const QuestionFieldNoDeps = Html.component({
  name: "QuestionField",
  props: Schema.Struct({ surface: AskSurface }),
  model: FieldModel,
  message: FieldMessage,
  events: FieldEvents,
}).make({
  init: () => ({ text: "", failure: null }),
  update: {
    ChangedText: ($, { value }) => $.evolve({ text: value }),
    SubmittedAsk: ($) => {
      const text = $.model.text.trim();
      return text === ""
        ? $.model
        : $.evolve({ failure: null }).run(
            SendQuestion.make({ text }).pipe(
              Command.map((outcome) => FieldMessage.CompletedSendQuestion({ text, outcome })),
            ),
          );
    },
    CompletedSendQuestion: ($, { text, outcome }) => {
      const entry = askedOf(text, outcome);
      return entry === undefined
        ? $.evolve({ failure: outcome._tag === "FailedQuestion" ? outcome.failure : Failure.Unexpected() })
        : $.set({ text: "", failure: null }).emit(FieldEvents.Asked({ entry }));
    },
  },
  view: (h, model) => {
    const surface = words[h.props.surface];
    const sending = h.isRunning(SendQuestion);
    return h.form
      .class("ask-form")
      .attr("novalidate", "")
      .style({ flexWrap: "wrap" })
      .on("submit", FieldMessage.SubmittedAsk())
      .children(
        // Its own first row, above the field (`.composer-error` takes the whole width).
        model.failure === null
          ? null
          : h.p
              .class("composer-error")
              .attr("role", "alert")
              .children(`Not sent. ${failureCopy(model.failure)}`),
        h.label.class("sr").attr("for", surface.id).children(surface.label),
        Input(h, {
          props: { value: model.text },
          onUpdate: ({ value }) => FieldMessage.ChangedText({ value }),
        })
          .class("input")
          .attrs({
            id: surface.id,
            type: "text",
            placeholder: surface.label,
            autocomplete: "off",
            maxlength: "2000",
            "aria-invalid": model.failure === null ? "false" : "true",
          }),
        h.button
          .class(surface.button)
          .attr("type", "submit")
          .disabled(sending)
          .children(sending ? "Asking" : "Ask"),
      );
  },
});
