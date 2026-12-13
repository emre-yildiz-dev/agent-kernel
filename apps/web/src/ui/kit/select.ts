/**
 * A labelled select field (story 64, EXPERIENCE.md "Select": a native `<select>` is the accepted first step), drawn in
 * the classes of `kernel.css`: `div.field > label.field-label, select.select, p.field-error, p.field-hint`. The first
 * option is the placeholder with the empty value. One implementation for every form that chooses from a list; the
 * caller passes the ids, the label, the hint and the error line, since its call sites differ in them.
 */
import type { Renderer } from "effect/ui";
import type { Html } from "effect/ui/html";
import { describedBy, errorLine, type FieldError, type FieldHint, hintLine } from "./field.js";

export type SelectOption = Readonly<{ value: string; text: string }>;

export type SelectFieldOptions<M> = Readonly<{
  /** The select's element id; the label points at it. */
  id: string;
  label: string;
  value: string;
  /** The first option's words, with the empty value. */
  placeholder: string;
  options: ReadonlyArray<SelectOption>;
  /** So a Command can move the focus to it. */
  ref?: Renderer.Ref<HTMLSelectElement>;
  disabled: boolean;
  /** The line under the field; `undefined` while it is valid. */
  error?: FieldError | undefined;
  hint?: FieldHint | undefined;
  /** 44 px tall, as a composer's controls are. */
  tall?: boolean;
  onChange: (value: string) => M;
}>;

export const selectField = <M>(h: Html.H<M>, options: SelectFieldOptions<M>) => {
  const select = h.select
    .class("select")
    .attrs({
      id: options.id,
      required: "",
      "aria-invalid": options.error === undefined ? undefined : "true",
      "aria-describedby": describedBy(options.error, options.hint),
    })
    .style(options.tall === true ? { minBlockSize: "44px" } : {})
    .disabled(options.disabled)
    .value(options.value)
    .on("change", ({ value }) => options.onChange(value))
    .children(
      h.option.attr("value", "").children(options.placeholder),
      options.options.map((option) => h.option.key(option.value).attr("value", option.value).children(option.text)),
    );
  return h.div
    .class("field")
    .children(
      h.label.class("field-label").attr("for", options.id).children(options.label),
      options.ref === undefined ? select : select.ref(options.ref),
      errorLine(h, options.error),
      hintLine(h, options.hint),
    );
};
