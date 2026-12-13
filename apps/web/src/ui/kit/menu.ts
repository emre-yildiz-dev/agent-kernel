/**
 * The user menu (story 66): kit `Menu` as the app bar's account menu, ported from the template's `ui/kit/menu.ts` and
 * drawn in the classes of `kernel.css` (`.user-menu`; the popup's classes are the app's section of it). A trigger with
 * the signed-in person's name and one item, "Sign out". The kit owns keyboard, focus, placement and ARIA; the parent
 * stores `open`.
 */
import type { Html } from "effect/ui/html";
import { Menu } from "effect/ui/kit";

export type UserMenuItem = "Sign out";
const items: ReadonlyArray<{ readonly value: UserMenuItem; readonly label: string }> = [
  { value: "Sign out", label: "Sign out" },
];

const isUserMenuItem = (value: string): value is UserMenuItem => items.some((item) => item.value === value);

export type UserMenuOptions<M> = Readonly<{
  /** The parent owns whether the popup shows. */
  open: boolean;
  /** What the trigger shows: the name the session sent. */
  triggerLabel: string;
  onRequestOpen: () => M;
  onRequestClose: () => M;
  /** The item the person picked. Picking closes the menu through `onRequestClose` as well. */
  onPick: (item: UserMenuItem) => M;
}>;

export const userMenu = <M>(h: Html.H<M>, options: UserMenuOptions<M>) =>
  Menu(h, {
    key: "user-menu",
    props: { open: options.open, items },
    onEmit: {
      RequestedOpen: () => options.onRequestOpen(),
      RequestedClose: () => options.onRequestClose(),
      Picked: ({ value }) => (isUserMenuItem(value) ? options.onPick(value) : undefined),
      Highlighted: () => undefined,
      RequestedQuery: () => undefined,
      Settled: () => undefined,
    },
    view: (menu) =>
      h.div.children(
        menu.trigger({ element: h.button.class("user-menu") }).children(h.span.children(options.triggerLabel)),
        menu.backdrop(h.div.class("menu-backdrop")),
        menu
          .positioner(h.div.class("menu-positioner"))
          .children(
            menu
              .popup(h.div.class("menu-popup"))
              .children(
                ...items.map((item) =>
                  menu.item({ element: h.div.class("menu-item"), value: item.value }).children(item.label),
                ),
              ),
          ),
      ),
  });
