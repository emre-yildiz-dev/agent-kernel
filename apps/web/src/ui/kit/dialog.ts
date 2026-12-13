/**
 * The dialog frame (story 64, EXPERIENCE.md "Dialog"): kit `Dialog` as a modal over the view, ported from the
 * template's `ui/kit/dialog.ts` and drawn in the classes of `kernel.css` (`.scrim`, `.dialog`). The template's frame
 * held a description and two buttons; this one holds any body the caller draws under the title, a form included.
 *
 * Cancel holds the first focus: the body places it where its actions go, through `cancel`. Escape, a press outside and
 * Cancel ask to close through `onRequestClose`; the parent decides by setting `open`, so it can refuse a close while a
 * send is in flight. One level of overlay: a dialog never opens over a dialog.
 *
 * The kit draws its portal as a strip in the top layer, so the scrim is placed against the viewport
 * (`position: fixed`).
 */
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Dialog, type DialogDismissReason } from "effect/ui/kit";

export type { DialogDismissReason } from "effect/ui/kit";

export type DialogParts<M> = Readonly<{
  /** The Cancel button: it closes the dialog and holds the first focus. */
  cancel: (label: string, options?: Readonly<{ disabled?: boolean }>) => View.Input<M>;
}>;

export type DialogFrameOptions<M> = Readonly<{
  /** The dialog's identity among its parent's dialogs. */
  key: string;
  /** The parent owns whether it shows. */
  open: boolean;
  /** The heading, the dialog's name. */
  title: string;
  /** `data-card` of the popup, for the screen's styles and tests. */
  card?: string;
  /** Drawn under the title, only while the dialog shows. */
  body: (parts: DialogParts<M>) => View.Input<M>;
  onRequestClose: (reason: DialogDismissReason) => M;
}>;

export const dialogFrame = <M>(h: Html.H<M>, options: DialogFrameOptions<M>) =>
  Dialog(h, {
    key: options.key,
    props: { open: options.open },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: ({ reason }) => options.onRequestClose(reason),
      Settled: () => undefined,
    },
    // The portal is `undefined` while the dialog is closed; the wrapping `div` is the view's one node either way.
    view: (dialog) =>
      h.div.attr("data-part", options.key).children(
        options.open
          ? dialog.portal(h.div)?.children(
              dialog.viewport(h.div.class("scrim").style({ position: "fixed" })).children(
                dialog.popup(h.div.class("dialog").attr("data-card", options.card)).children(
                  dialog.title(h.h2).children(options.title),
                  options.body({
                    cancel: (label, cancel) =>
                      dialog
                        .initialFocus(dialog.close(h.button.class("btn btn--secondary")))
                        .disabled(cancel?.disabled ?? false)
                        .children(label),
                  }),
                ),
              ),
            )
          : null,
      ),
  });
