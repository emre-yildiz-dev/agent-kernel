/**
 * The shell's view functions (story 66, REQ-242, REQ-243, REQ-479), in the classes of `kernel.css` (sections 3 and 8).
 * Top to bottom: the simulation bar (simulation databases only), the app bar (wordmark, surface name, connection dot,
 * user menu), the tabs (finance and console), the view. Stateless pieces, so each is a function of `h`; the root owns
 * every state they draw.
 *
 * Values are drawn as the `session` export sent them (AD-20). The only derivation is the date of a working day, through
 * `workingDayText`, the one shared piece.
 */
import type { SessionExport } from "@kernel/domain/messages/out/exports/session";
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Button } from "effect/ui/kit";
import type { Connection } from "../refresh.js";
import { AppRoute } from "../routes.js";
import { type EmptyIcon, type EmptyState, type ScreenTag, type Surface, screens, tabRoute } from "../surfaces.js";
import { workingDayText } from "./workingDay.js";

// ICONS — 24 px stroke drawings, the mockups' sprite drawn inline.

export type Icon = EmptyIcon | "alert" | "clock";

const iconPaths: { readonly [I in Icon]: ReadonlyArray<string> } = {
  receipt: ["M6.5 3.5h11v17l-1.8-1.2-1.9 1.2-1.8-1.2-1.8 1.2-1.9-1.2-1.8 1.2z", "M9.5 8h5M9.5 11.5h5M9.5 15h3"],
  inbox: ["M4 13.5l2.6-7.5h10.8L20 13.5V19H4z", "M4 13.5h5l1 2.5h4l1-2.5h5"],
  search: ["M16 16l4.5 4.5", "M17.5 11a6.5 6.5 0 1 1-13 0a6.5 6.5 0 1 1 13 0z"],
  bolt: ["M13 3.5L5.5 13.5H11L10 20.5l7.5-10H12z"],
  scale: ["M12 4v16M7 20h10M5 8h14", "M5 8l-2.5 6a2.7 2.7 0 005 0zM19 8l-2.5 6a2.7 2.7 0 005 0z"],
  doc: ["M7 3.5h7l4 4v13H7z", "M14 3.5v4h4M9.5 12h6M9.5 15.5h6"],
  flag: ["M6 21V4M6 5h11l-2 3.5 2 3.5H6"],
  pen: ["M4.5 19.5l1-4L16 5a1.8 1.8 0 012.5 0l.5.5a1.8 1.8 0 010 2.5L8.5 18.5z", "M14.5 6.5l3 3"],
  people: [
    "M12 8.5a3 3 0 1 1-6 0a3 3 0 1 1 6 0z",
    "M3.5 19.5c.6-3 2.8-4.7 5.5-4.7s4.9 1.7 5.5 4.7",
    "M18.9 9.5a2.4 2.4 0 1 1-4.8 0a2.4 2.4 0 1 1 4.8 0z",
    "M16.2 14.8c2.3 0 3.9 1.4 4.4 3.8",
  ],
  alert: ["M12 4.5l8.7 15H3.3z", "M12 10v4.5M12 17.1v.4"],
  clock: ["M20.5 12a8.5 8.5 0 1 1-17 0a8.5 8.5 0 1 1 17 0z", "M12 7.5V12l3 2"],
};

/** `svg.icon`: decorative, so hidden from assistive technology; the words beside it carry the meaning. */
export const icon = <M>(h: Html.H<M>, name: Icon) =>
  h.svg
    .class("icon")
    .attrs({ viewBox: "0 0 24 24", "aria-hidden": "true" })
    .children(iconPaths[name].map((d) => h.path.attr("d", d)));

/** The wordmark's circle in a circle. */
const brandMark = <M>(h: Html.H<M>) =>
  h.svg
    .class("brand-mark")
    .attrs({ viewBox: "0 0 18 18", "aria-hidden": "true" })
    .children(
      h.circle.attrs({ cx: "9", cy: "9", r: "7.5", fill: "none", stroke: "currentColor", "stroke-width": "1.4" }),
      h.circle.attrs({ cx: "9", cy: "9", r: "2.6", fill: "currentColor" }),
    );

/** `.brand`: the mark and the name. A link on a signed-in screen, plain text on the sign-in page. */
export const brand = <M>(h: Html.H<M>, href?: string) =>
  href === undefined
    ? h.span.class("brand").children(brandMark(h), "Çekirdek")
    : h.a.class("brand").attr("href", href).children(brandMark(h), "Çekirdek");

// SIMULATION BAR

/**
 * `.sim-bar`, on every signed-in screen of a simulation database and nowhere else (REQ-242): the working day with its
 * date, and that the date is simulated (REQ-479). Nothing on a live database.
 */
export const simulationBar = <M>(h: Html.H<M>, session: SessionExport, surface: Surface) => {
  if (session.mode !== "simulation") return null;
  const day = workingDayText(session.anchorDate, session.workingDay);
  return h.div
    .class("sim-bar")
    .attr("role", "note")
    .children(
      h.b.children("Simulation"),
      h.span.children(`${day.charAt(0).toUpperCase()}${day.slice(1)} (simulated date). ${surface.synthetic}`),
    );
};

// APP BAR

const connectionWords: { readonly [C in Connection]: string } = {
  Live: "Live",
  Connecting: "Connecting",
  Reconnecting: "Reconnecting",
  Offline: "Offline",
};

/** `.live`: the update stream's state as a dot and a word. Below 700 px only the dot shows; its name stays. */
export const connectionDot = <M>(h: Html.H<M>, connection: Connection) =>
  h.span
    .class("live")
    .attr("data-live", connection.toLowerCase())
    .attr("role", "status")
    .attr("aria-label", `Live updates: ${connectionWords[connection]}`)
    .children(h.span.children(connectionWords[connection]));

export type AppBarOptions<M> = Readonly<{
  surface: Surface;
  /** The role's first screen: where the wordmark leads. */
  home: AppRoute;
  connection: Connection;
  /** The user menu, a component the root draws with its own `open` state. */
  userMenu: View.Input<M>;
  /** The console's "Ask" button, drawn before the user menu (story 70). */
  ask?: View.Input<M> | undefined;
}>;

/** `header.app-bar`: wordmark, surface name (finance and console), connection dot, user menu. */
export const appBar = <M>(h: Html.H<M>, options: AppBarOptions<M>) =>
  h.header
    .class("app-bar")
    .children(
      brand(h, AppRoute.print(options.home)),
      options.surface.name === undefined ? null : h.span.class("surface-name").children(options.surface.name),
      h.div.class("app-bar-end").children(connectionDot(h, options.connection), options.ask ?? null, options.userMenu),
    );

// TABS

/**
 * `nav.tabs`: one link per screen of the surface, the open one `aria-selected`. A surface of one screen has none. Every
 * tab leads to a route of the list, so there is no dead link.
 */
export const tabs = <M>(h: Html.H<M>, surface: Surface, selected: ScreenTag) =>
  surface.tabs.length === 0
    ? null
    : h.nav
        .class("tabs")
        .attr("role", "tablist")
        .attr("aria-label", surface.tabsLabel)
        .children(
          surface.tabs.map((tag) =>
            h.a
              .key(tag)
              .class("tab")
              .attr("role", "tab")
              .attr("aria-selected", tag === selected ? "true" : "false")
              .attr("href", AppRoute.print(tabRoute(tag)))
              .children(screens[tag].label),
          ),
        );

// BANNER, EMPTY STATE, LOADING

export type Tone = "neutral" | "reject" | "person" | "pending" | "accept";

export type BannerOptions<M> = Readonly<{
  tone: Tone;
  icon: Icon;
  text: string;
  /** `alert` for what went wrong, `status` for news. */
  role: "alert" | "status";
  /** A button at the banner's end, such as "Try again". */
  action?: Readonly<{ label: string; onPress: M }> | undefined;
}>;

/** `.banner`: the tone's soft fill, an icon in its ink, one sentence, an optional button at the end. */
export const banner = <M>(h: Html.H<M>, options: BannerOptions<M>) =>
  h.div
    .class("banner")
    .attr("data-tone", options.tone)
    .attr("role", options.role)
    .children(
      icon(h, options.icon),
      h.span.children(options.text),
      options.action === undefined
        ? null
        : Button(h, { props: { type: "button" }, onPress: options.action.onPress })
            .class("btn btn--secondary")
            .children(options.action.label),
    );

/** `.empty`: one icon, a heading, one sentence that says what will appear. No illustration. */
export const emptyState = <M>(h: Html.H<M>, empty: EmptyState) =>
  h.div
    .class("thread")
    .children(h.div.class("empty").children(icon(h, empty.icon), h.h2.children(empty.title), h.p.children(empty.text)));

/** The neutral loading view: skeleton cards, never a spinner alone. Named "Loading" for assistive technology. */
export const loadingView = <M>(h: Html.H<M>) =>
  h.div
    .class("thread")
    .attr("role", "status")
    .attr("aria-busy", "true")
    .attr("aria-label", "Loading")
    .children(
      h.span.class("skeleton").attr("data-w", "35"),
      h.div
        .class("card")
        .children(
          h.div
            .class("card-body")
            .children(h.span.class("skeleton").attr("data-w", "90"), h.span.class("skeleton").attr("data-w", "70")),
        ),
      h.div
        .class("card")
        .children(
          h.div
            .class("card-body")
            .children(h.span.class("skeleton").attr("data-w", "20"), h.span.class("skeleton").attr("data-w", "50")),
        ),
    );
