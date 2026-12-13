/**
 * A labelled text area field (story 64, EXPERIENCE.md "Text area field": kit `Field` with a native `<textarea>`),
 * drawn in the classes of `kernel.css`: `div.field > label.field-label, textarea.textarea, p.field-error,
 * p.field-hint`. A text area is where a person's reason is recorded as written, so it is always required. Enter keeps
 * its new line. The caller passes the ids, the label, the hint and the error line.
 */
import type { Renderer } from "effect/ui";
import type { Html } from "effect/ui/html";
import { describedBy, errorLine, type FieldError, type FieldHint, hintLine } from "./field.js";

export type TextareaFieldOptions<M> = Readonly<{
  /** The text area's element id; the label points at it. */
  id: string;
  label: string;
  value: string;
  /** So a Command can move the focus to it. */
  ref?: Renderer.Ref<HTMLTextAreaElement>;
  disabled: boolean;
  /** The line under the field; `undefined` while it is valid. */
  error?: FieldError | undefined;
  hint?: FieldHint | undefined;
  /** Three by default. */
  rows?: number;
  onInput: (value: string) => M;
}>;

export const textareaField = <M>(h: Html.H<M>, options: TextareaFieldOptions<M>) => {
  const textarea = h.textarea
    .class("textarea")
    .attrs({
      id: options.id,
      rows: String(options.rows ?? 3),
      required: "",
      "aria-invalid": options.error === undefined ? undefined : "true",
      "aria-describedby": describedBy(options.error, options.hint),
    })
    .disabled(options.disabled)
    .value(options.value)
    .on("input", ({ value }) => options.onInput(value));
  return h.div
    .class("field")
    .children(
      h.label.class("field-label").attr("for", options.id).children(options.label),
      options.ref === undefined ? textarea : textarea.ref(options.ref),
      errorLine(h, options.error),
      hintLine(h, options.hint),
    );
};
