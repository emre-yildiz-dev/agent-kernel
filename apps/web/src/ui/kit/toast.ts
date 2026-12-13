/**
 * The toast (story 64, EXPERIENCE.md "Toast"): one line, the result of a sent message, in a `.toast-stack` at the top
 * of the view. Its words repeat the button's. A success leaves on a timer, by `ExpireToast`, a Command that sleeps, so
 * a test moves the `TestClock`; a failure (`stays`) is shown until it is dismissed.
 *
 * One implementation for every page, taken from the copies of settings (story 62) and finance (story 43). A page holds
 * the shown toast and a counter in its Model, spreads `toastMessageFields` into its message union, and draws
 * `toastView` as a sibling of its content. The view always returns the keyed `.toast-stack`, empty while no toast is
 * shown, so a toast's arrival or departure never shifts the nodes beside it.
 *
 * The kit's `ToastProvider` (EXPERIENCE.md's component table) would move toasts to the app shell; that swap is left to
 * a later story.
 */
import { Duration, Effect, Schema } from "effect";
import { Command, UiSchema } from "effect/ui";
import type { Html } from "effect/ui/html";
import type { Tone } from "../shell.js";

export const ToastTone = Schema.Literals(["accept", "person", "reject", "neutral"]);
export type ToastTone = typeof ToastTone.Type;

/** A shown toast: its number (so a late timer of an older one does nothing), its words and tone. */
export const Toast = Schema.Struct({
  id: Schema.Number,
  text: Schema.String,
  tone: ToastTone,
  /** A failure stays until dismissed. */
  stays: Schema.Boolean,
});
export type Toast = typeof Toast.Type;

/** How long a success toast is shown, unless the page names its own time. */
export const TOAST_SECONDS = 4;

/** As a field record, so a page spreads it into its own message union. */
export const toastMessageFields = {
  ExpiredToast: { id: Schema.Number },
  ClickedDismissToast: {},
} as const;
export const ToastMessage = UiSchema.TaggedEnum(toastMessageFields);

/** A success toast leaves after `seconds`: `ExpiredToast {id}` hides it only if no later toast replaced it. */
export const ExpireToast = Command.make(
  "@kernel/web/kit/ExpireToast",
  { args: { id: Schema.Number, seconds: Schema.Number } },
  ({ id, seconds }) => Effect.sleep(Duration.seconds(seconds)).pipe(Effect.as(ToastMessage.ExpiredToast({ id }))),
);

/** The next toast after `count` raised: the toast and the new count, for the page's Model. */
export const nextToast = (
  count: number,
  toast: Readonly<{ text: string; tone: ToastTone; stays?: boolean }>,
): { readonly toast: Toast; readonly toasts: number } => {
  const id = count + 1;
  return { toast: { id, text: toast.text, tone: toast.tone, stays: toast.stays ?? false }, toasts: id };
};

/** The toast still shown once the timer of toast `id` ran out. */
export const afterExpiry = (shown: Toast | null, id: number): Toast | null => (shown?.id === id ? null : shown);

const closePath = "M6.5 6.5l11 11M17.5 6.5l-11 11";

export type ToastViewOptions<M> = Readonly<{
  /** The dismiss button's message. Without it the toast has no dismiss button. */
  onDismiss?: M;
}>;

/** `div.toast-stack`, always present and keyed, holding the shown `div.toast` if there is one. */
export const toastView = <M>(h: Html.H<M>, toast: Toast | null, options: ToastViewOptions<M> = {}) =>
  h.div
    .key("toast-stack")
    .class("toast-stack")
    .children(
      toast === null
        ? null
        : h.div
            .key(String(toast.id))
            .class("toast")
            .attrs({ "data-tone": toast.tone satisfies Tone, role: toast.stays ? "alert" : "status" })
            .children(
              toast.text,
              options.onDismiss === undefined
                ? null
                : h.button
                    .class("toast-close")
                    .attrs({ type: "button", "aria-label": "Dismiss" })
                    .on("click", options.onDismiss)
                    .children(
                      h.svg
                        .class("icon")
                        .attrs({ viewBox: "0 0 24 24", "aria-hidden": "true" })
                        .children(h.path.attr("d", closePath)),
                    ),
            ),
    );
