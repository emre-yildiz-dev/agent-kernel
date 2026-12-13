/**
 * What the kit's select and text area fields share (story 64): the error line and the hint under a control, and the
 * `aria-describedby` that names them. The caller passes the ids, since `h.id` builds them from its own component path.
 */
import type { Html } from "effect/ui/html";

/** The line under a control after a send was tried. `undefined` while the control is valid. */
export type FieldError = Readonly<{ id: string; text: string }>;

/** A hint under a control. Without an id it is not named by `aria-describedby`. */
export type FieldHint = Readonly<{ id?: string; text: string }>;

export const describedBy = (error: FieldError | undefined, hint: FieldHint | undefined): string | undefined => {
  const ids = [error?.id, hint?.id].filter((id): id is string => id !== undefined);
  return ids.length === 0 ? undefined : ids.join(" ");
};

/** `p.field-error`, announced. */
export const errorLine = <M>(h: Html.H<M>, error: FieldError | undefined) =>
  error === undefined ? null : h.p.class("field-error").attrs({ id: error.id, role: "alert" }).children(error.text);

/** `p.field-hint`. */
export const hintLine = <M>(h: Html.H<M>, hint: FieldHint | undefined) =>
  hint === undefined ? null : h.p.class("field-hint").attr("id", hint.id).children(hint.text);
