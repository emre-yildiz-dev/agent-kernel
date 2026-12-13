/**
 * The route list and the guard (story 66, REQ-244, REQ-426, AD-17). Data, so a screen story adds its page with one
 * line in the root's `match` and nothing here changes but the empty state it replaces.
 *
 * Three surfaces, one per role (EXPERIENCE.md, "Information architecture"). The role comes from the session, never
 * from the URL or a form. A route of another surface leads to the role's first screen: no "forbidden" page is drawn.
 */
import type { SessionExport } from "@kernel/domain/messages/out/exports/session";
import type { Role } from "@kernel/domain/vocabulary";
import { AppRoute, type AppRouteTag } from "./routes.js";
import type { Session } from "./session.js";

/** The routes of a screen: every route but the root, the sign-in page and the catch-all. */
export type ScreenTag = Exclude<AppRouteTag, "Index" | "SignIn" | "Invite" | "NotFound">;

/** The icons an empty state can show; `shell.ts` draws them. */
export type EmptyIcon = "receipt" | "inbox" | "search" | "bolt" | "scale" | "doc" | "flag" | "pen" | "people";

/** What a screen not built yet shows in its place: one icon, a heading, one sentence. */
export type EmptyState = Readonly<{ icon: EmptyIcon; title: string; text: string }>;

export type Screen = Readonly<{
  surface: Role;
  /** The tab that is selected while the screen is open. */
  tab: ScreenTag;
  /** The tab's label, and the page's title. */
  label: string;
  empty: EmptyState;
}>;

export const screens: { readonly [K in ScreenTag]: Screen } = {
  Chat: {
    surface: "employee",
    tab: "Chat",
    label: "Chat",
    empty: {
      icon: "receipt",
      title: "Chat",
      text: "Your receipts and their decisions appear here once this screen is built.",
    },
  },
  FinanceQueue: {
    surface: "finance",
    tab: "FinanceQueue",
    label: "Queue",
    empty: { icon: "inbox", title: "Queue", text: "The queue of a working day appears here once its screen is built." },
  },
  FinanceProposals: {
    surface: "finance",
    tab: "FinanceProposals",
    label: "Proposals",
    empty: {
      icon: "people",
      title: "Proposals",
      text: "New precedents and merged entries appear here once this screen is built.",
    },
  },
  FinanceMemory: {
    surface: "finance",
    tab: "FinanceMemory",
    label: "Memory",
    empty: { icon: "doc", title: "Memory", text: "The precedents of each kind appear here once this screen is built." },
  },
  ConsoleTrace: {
    surface: "operator",
    tab: "ConsoleTrace",
    label: "Run trace",
    empty: {
      icon: "search",
      title: "Run trace",
      text: "The record events of a job appear here in order once this screen is built.",
    },
  },
  ConsoleTraceJob: {
    surface: "operator",
    tab: "ConsoleTrace",
    label: "Run trace",
    empty: {
      icon: "search",
      title: "Run trace",
      text: "The record events of this job appear here in order once this screen is built.",
    },
  },
  ConsoleEnergy: {
    surface: "operator",
    tab: "ConsoleEnergy",
    label: "Energy",
    empty: { icon: "bolt", title: "Energy", text: "Energy per decision appears here once this screen is built." },
  },
  ConsoleCost: {
    surface: "operator",
    tab: "ConsoleCost",
    label: "Cost",
    empty: { icon: "inbox", title: "Cost", text: "The calls and their cost appear here once this screen is built." },
  },
  ConsoleEvals: {
    surface: "operator",
    tab: "ConsoleEvals",
    label: "Evals",
    empty: {
      icon: "scale",
      title: "Evals",
      text: "Student versions and their gate appear here once this screen is built.",
    },
  },
  ConsoleSettings: {
    surface: "operator",
    tab: "ConsoleSettings",
    label: "Agents' settings",
    empty: {
      icon: "pen",
      title: "Agents' settings",
      text: "The settings and their change log appear here once this screen is built.",
    },
  },
  ConsoleMemory: {
    surface: "operator",
    tab: "ConsoleMemory",
    label: "Memory",
    empty: { icon: "doc", title: "Memory", text: "The precedents of each kind appear here once this screen is built." },
  },
  ConsoleDrill: {
    surface: "operator",
    tab: "ConsoleDrill",
    label: "Incident drill",
    empty: {
      icon: "flag",
      title: "Incident drill",
      text: "The drill appears here, beat by beat, once its screen is built.",
    },
  },
};

export type Surface = Readonly<{
  /** The app bar's surface name; the employee's surface shows none. */
  name: string | undefined;
  /** The tab bar's accessible name; a surface of one screen has no tab bar. */
  tabsLabel: string;
  tabs: ReadonlyArray<ScreenTag>;
  /** Where the role lands after signing in, and where a route of another surface leads. */
  first: () => AppRoute;
  /** What the simulation bar adds after the working day. */
  synthetic: string;
}>;

export const surfaces: { readonly [R in Role]: Surface } = {
  employee: {
    name: undefined,
    tabsLabel: "Employee views",
    tabs: [],
    first: () => AppRoute.Chat(),
    synthetic: "Receipts and verdicts are synthetic.",
  },
  finance: {
    name: "Finance",
    tabsLabel: "Finance views",
    tabs: ["FinanceQueue", "FinanceProposals", "FinanceMemory"],
    first: () => AppRoute.FinanceQueue(),
    synthetic: "Receipts and verdicts are synthetic.",
  },
  operator: {
    name: "Operator console",
    tabsLabel: "Operator console views",
    tabs: [
      "ConsoleTrace",
      "ConsoleEnergy",
      "ConsoleCost",
      "ConsoleEvals",
      "ConsoleSettings",
      "ConsoleMemory",
      "ConsoleDrill",
    ],
    first: () => AppRoute.ConsoleTrace(),
    synthetic: "Receipts, verdicts and scripted token counts are synthetic.",
  },
};

/** The route of a tab, to link it. Every tab is a screen without params. */
export const tabRoute = (tag: ScreenTag): AppRoute =>
  tag === "ConsoleTraceJob" ? AppRoute.ConsoleTrace() : AppRoute[tag]();

/** The screen a route opens, if it is one. */
export const screenOf = (route: AppRoute): Screen | undefined =>
  route._tag === "Index" || route._tag === "SignIn" || route._tag === "Invite" || route._tag === "NotFound"
    ? undefined
    : screens[route._tag];

/** What the root does with a route: draw it, or replace it with another. */
export type Place = { readonly _tag: "Render" } | { readonly _tag: "Redirect"; readonly to: AppRoute };

const render: Place = { _tag: "Render" };
const redirect = (to: AppRoute): Place => ({ _tag: "Redirect", to });

/** Where an authenticated session goes from `route`: its own screen stays, anything else leads to the first. */
const placeForSession = (session: SessionExport, route: AppRoute): Place =>
  screenOf(route)?.surface === session.role ? render : redirect(surfaces[session.role].first());

/**
 * The guard. Nothing is decided before the session has answered (`Loading`), nor when it could not be asked
 * (`Unreachable`): the root shows the loading view or the banner, and no redirect loop starts. Nobody signed in: the
 * sign-in page, from every route. Signed in: the role's own screens, and its first screen from anywhere else.
 *
 * An invite link (story 105) stays for both: nobody signed in, so the page can read its fragment; signed in, so the
 * page can say whose session this is and offer to sign out and use the link, instead of dropping it silently.
 */
export const placeFor = (session: Session, route: AppRoute): Place => {
  switch (session._tag) {
    case "Loading":
    case "Unreachable":
      return render;
    case "Anonymous":
      return route._tag === "SignIn" || route._tag === "Invite" ? render : redirect(AppRoute.SignIn());
    case "Authenticated":
      return route._tag === "Invite" ? render : placeForSession(session.session, route);
  }
};
