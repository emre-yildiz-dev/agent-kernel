/**
 * The root (story 66, REQ-241, REQ-242, REQ-243, REQ-244, REQ-426): the route, the session, the update stream's
 * connection and the user menu. It asks the server who is signed in, guards every route by session and role, and draws
 * the sign-in page or the shell around the route's screen.
 *
 * - **The route** arrives through props (`Router.props(AppRoute)`) and every later change through
 *   `Router.subscription`, so each navigation is in the message log. A redirect is `Router.replace` ended with
 *   `Command.asNoop`: the new route comes back through the subscription. `placeFor` (`surfaces.ts`) decides, with one
 *   exception: signed in by an invite link (story 105), the root goes straight to the new role's first screen itself.
 * - **The session** follows `sessionAfter` for `FetchSession` and `SignOut`. `SignIn` is the sign-in page's: a refusal
 *   or a failure stays there, and the root learns only `SignedIn` with the session the server sent (AD-17).
 * - **The update stream**: the shell owns the one subscription, only while someone is signed in and not on an invite
 *   link (story 105), and keeps its connection for the dot. A notice runs `RefetchExports`, which refetches whichever
 *   export the open screen watches; on the run trace, a notice naming the shown job, a poll or a reconnect also runs
 *   `RefetchTrace` for it (story 107). A screen never opens a second stream.
 * - **A screen not built yet** shows its empty state. A screen story replaces that with its page: one line in
 *   `screenView`.
 */
import { SessionExport } from "@kernel/domain/messages/out/exports/session";
import { Layer, Schema } from "effect";
import { Command, Component, Head, Router, UiSchema } from "effect/ui";
import { Html, HtmlCommand, HtmlHead } from "effect/ui/html";
import { failureCopy } from "./api/failure.js";
import { ChatPage } from "./page/chat.js";
import { CostPage } from "./page/cost.js";
import { DrillPage } from "./page/drill.js";
import { EnergyPage } from "./page/energy.js";
import { EvalsPage } from "./page/evals.js";
import { FinanceProposalsPage } from "./page/financeProposals.js";
import { FinanceQueuePage } from "./page/financeQueue.js";
import { AcceptInvite, CheckInviteAccount, InvitePage, InviteSignedInPage } from "./page/invite.js";
import { MemoryPage } from "./page/memory.js";
import { SettingsPage } from "./page/settings.js";
import { SignInPage } from "./page/signIn.js";
import { RefetchTrace } from "./page/trace/queries.js";
import { TracePage } from "./page/trace.js";
import { QuestionPanel } from "./question/panel.js";
import { Connection, RefetchExports, refreshMessageFields, refreshSubscription, UpdateFeed } from "./refresh.js";
import { AppRoute } from "./routes.js";
import {
  FetchSession,
  Session,
  type SessionMessage,
  SignIn,
  SignOut,
  sessionAfter,
  sessionMessageFields,
} from "./session.js";
import { placeFor, type Screen, screenOf, surfaces } from "./surfaces.js";
import { userMenu } from "./ui/kit/menu.js";
import { appBar, banner, brand, icon, loadingView, simulationBar, tabs } from "./ui/shell.js";

// MODEL

export const AppModel = Schema.Struct({
  route: AppRoute,
  session: Session,
  /** The update stream's state, for the connection dot. */
  connection: Connection,
  menuOpen: Schema.Boolean,
  /** The person signed out: the sign-in page says the session ended. */
  ended: Schema.Boolean,
  /** The server did not end the session: the person stays signed in, and the shell says the sign-out failed. */
  signOutFailed: Schema.Boolean,
  /** The console's question panel is open (story 70). It stays open across tabs. */
  askOpen: Schema.Boolean,
});
export type AppModel = typeof AppModel.Type;

// MESSAGES

export const AppMessage = UiSchema.TaggedEnum({
  ...sessionMessageFields,
  ...refreshMessageFields,
  ChangedRoute: { route: AppRoute },
  SignedIn: { session: SessionExport },
  ClickedRetrySession: {},
  RequestedOpenMenu: {},
  RequestedCloseMenu: {},
  PickedSignOut: {},
  ClickedAsk: {},
  ClosedAsk: {},
  CompletedFocusAsk: {},
  /** Story 105: the invite link opened is the signed-in account's own; go to its first screen. */
  RequestedHome: {},
});
export type AppMessage = typeof AppMessage.Type;

// VIEW

type H = Html.H<AppMessage>;

/** `.app` with no session yet: the neutral loading view, no shell. */
const loadingApp = (h: H) => h.div.class("app").children(h.main.class("view").children(loadingView(h)));

/** The session could not be asked: a reject banner with "Try again", in place of the form and the shell. */
const unreachableApp = (h: H, session: Extract<Session, { _tag: "Unreachable" }>) =>
  h.div
    .class("app")
    .attr("data-surface", "sign-in")
    .children(
      h.main.class("signin").children(
        h.div.class("signin-panel").children(
          h.div.class("signin-brand").children(brand(h), h.span.class("muted").children("agent kernel")),
          banner(h, {
            tone: "reject",
            icon: "alert",
            role: "alert",
            text:
              session.failure._tag === "Offline" ? "The server could not be reached." : failureCopy(session.failure),
            action: { label: "Try again", onPress: AppMessage.ClickedRetrySession() },
          }),
        ),
      ),
    );

/** The open screen's content: every screen is built (the drill, story 56, was the last). */
const screenView = (h: H, route: AppRoute, session: SessionExport, connection: Connection) => {
  // One key for both trace routes: the page, and its find field, stay while the chosen job changes.
  const trace = (jobId?: string) =>
    TracePage(h, {
      key: "trace",
      props: { ...(jobId === undefined ? {} : { jobId }), anchorDate: session.anchorDate, connection },
    });
  return AppRoute.match(route, {
    Chat: () =>
      ChatPage(h, {
        key: "chat",
        props: {
          connection,
          anchorDate: session.anchorDate,
          ...(session.questionsPerDay === undefined ? {} : { questionsPerDay: session.questionsPerDay }),
        },
      }),
    FinanceQueue: () => FinanceQueuePage(h, { key: "finance-queue", props: { anchorDate: session.anchorDate } }),
    FinanceProposals: () => FinanceProposalsPage(h, { key: "finance-proposals" }),
    FinanceMemory: () => MemoryPage(h, { key: "finance-memory", props: { role: "finance" } }),
    ConsoleTrace: () => trace(),
    ConsoleTraceJob: ({ params }) => trace(params.jobId),
    ConsoleEnergy: () => EnergyPage(h, { key: "energy", props: { anchorDate: session.anchorDate } }),
    ConsoleCost: () =>
      CostPage(h, { key: "cost", props: { anchorDate: session.anchorDate, workingDay: session.workingDay } }),
    ConsoleEvals: () =>
      EvalsPage(h, { key: "evals", props: { anchorDate: session.anchorDate, userId: session.userId } }),
    ConsoleSettings: () =>
      SettingsPage(h, { key: "settings", props: { userId: session.userId, anchorDate: session.anchorDate } }),
    ConsoleMemory: ({ search }) =>
      MemoryPage(h, {
        key: "console-memory",
        props: { role: "operator", ...(search.runId === undefined ? {} : { runId: search.runId }) },
      }),
    ConsoleDrill: () => DrillPage(h, { key: "drill", props: { anchorDate: session.anchorDate, mode: session.mode } }),
    // Never drawn inside the shell: the guard replaces them first, and the view draws an invite link outside it.
    Index: () => null,
    SignIn: () => null,
    Invite: () => null,
    NotFound: () => null,
  });
};

/** The shell around the screen: simulation bar, app bar, tabs, view (mockups 01 to 09). */
const shell = (h: H, model: AppModel, session: SessionExport, screen: Screen) => {
  const surface = surfaces[session.role];
  return h.div
    .class("app")
    .attr("data-surface", session.role)
    .children(
      simulationBar(h, session, surface),
      appBar(h, {
        surface,
        home: surface.first(),
        connection: model.connection,
        userMenu: userMenu(h, {
          open: model.menuOpen,
          triggerLabel: session.name,
          onRequestOpen: () => AppMessage.RequestedOpenMenu(),
          onRequestClose: () => AppMessage.RequestedCloseMenu(),
          onPick: () => AppMessage.PickedSignOut(),
        }),
        ask: session.role === "operator" ? askToggle(h, model.askOpen) : undefined,
      }),
      tabs(h, surface, screen.tab),
      // The console's question panel (story 70, mockup 03: after the tabs, before the view): mounted for the whole
      // session and hidden while closed, so its thread survives a change of tab and a close.
      session.role === "operator"
        ? QuestionPanel(h, {
            key: "ask-panel",
            props: {
              open: model.askOpen,
              anchorDate: session.anchorDate,
              questionsPerDay: session.questionsPerDay ?? null,
            },
            onEmit: { Closed: () => AppMessage.ClosedAsk() },
          })
        : null,
      h.main.class("view").children(
        h.div.class("view-main").children(
          model.signOutFailed
            ? h.div.class("thread").children(
                banner(h, {
                  tone: "reject",
                  icon: "alert",
                  role: "alert",
                  text: "The sign-out failed. You are still signed in.",
                  action: { label: "Try again", onPress: AppMessage.PickedSignOut() },
                }),
              )
            : null,
          screenView(h, model.route, session, model.connection),
        ),
      ),
    );
};

/** The console's "Ask" toggle: focus goes back to it when the panel closes. */
const AskToggle = Html.ref("AskToggle", "button");

/** The console's "Ask" in the app bar: opens and closes the question panel (story 70, mockup 03). */
const askToggle = (h: H, open: boolean) =>
  h.button
    .ref(AskToggle)
    .class("btn btn--secondary ask-toggle")
    .attrs({
      type: "button",
      "aria-controls": "ask-panel",
      "aria-expanded": open ? "true" : "false",
      "aria-label": "Ask a question",
    })
    .on("click", AppMessage.ClickedAsk())
    // Right after "Ask" the focus is still here, outside the panel: Escape closes it from here too.
    .on("keydown", ({ key }) => (open && key === "Escape" ? AppMessage.ClosedAsk() : undefined))
    .children(icon(h, "search"), h.span.children("Ask"));

const view = (h: H, model: AppModel) =>
  Session.match(model.session, {
    Loading: () => loadingApp(h),
    Unreachable: (session) => unreachableApp(h, session),
    // Any other route is the frame before the guard's redirect comes back: nothing protected is drawn.
    Anonymous: () =>
      // Story 105: an invite link, mounted only once the session has said nobody is signed in.
      model.route._tag === "Invite"
        ? h.div
            .class("app")
            .attr("data-surface", "sign-in")
            .children(
              InvitePage(h, {
                key: "invite",
                onEmit: { SignedIn: ({ session }) => AppMessage.SignedIn({ session }) },
              }),
            )
        : model.route._tag === "SignIn"
          ? h.div
              .class("app")
              .attr("data-surface", "sign-in")
              .children(
                SignInPage(h, {
                  key: "sign-in",
                  props: { ended: model.ended },
                  onEmit: { SignedIn: ({ session }) => AppMessage.SignedIn({ session }) },
                }),
              )
          : loadingApp(h),
    Authenticated: ({ session }) => {
      // Story 105 follow-up: an invite link opened while signed in says whose session this is, and offers to sign out
      // and use the link; the link of this account itself goes home.
      if (model.route._tag === "Invite") {
        return h.div
          .class("app")
          .attr("data-surface", "sign-in")
          .children(
            InviteSignedInPage(h, {
              key: "invite-signed-in",
              props: { name: session.name, role: session.role, signOutFailed: model.signOutFailed },
              onEmit: {
                RequestedSignOut: () => AppMessage.PickedSignOut(),
                SameAccount: () => AppMessage.RequestedHome(),
              },
            }),
          );
      }
      const screen = screenOf(model.route);
      return screen !== undefined && screen.surface === session.role ? shell(h, model, session, screen) : loadingApp(h);
    },
  });

/** The page's title: the screen's name, "Sign in", or "Invite link" (signed in or not). */
const titleOf = (model: AppModel): string => {
  const page =
    model.route._tag === "Invite"
      ? "Invite link"
      : model.session._tag === "Authenticated"
        ? screenOf(model.route)?.label
        : model.route._tag === "SignIn"
          ? "Sign in"
          : undefined;
  return page === undefined ? "Çekirdek" : `${page} · Çekirdek`;
};

// COMPONENT

/** The root without its Layers: what a test mounts with its own. */
export const AppNoDeps = Html.component({
  name: "App",
  props: Schema.Struct({ route: AppRoute }),
  model: AppModel,
  message: AppMessage,
}).make({
  init: ($) =>
    $.set({
      route: $.props.route,
      session: Session.Loading(),
      connection: "Connecting",
      menuOpen: false,
      ended: false,
      signOutFailed: false,
      askOpen: false,
    }).run(FetchSession.make()),
  update: ($, message) => {
    const model = $.model;
    /** The next model, and the guard's redirect from its route if it has one. */
    const guarded = (next: AppModel) => {
      const place = placeFor(next.session, next.route);
      return place._tag === "Redirect"
        ? $.set(next).run(Router.replace(AppRoute, place.to).pipe(Command.asNoop))
        : $.set(next);
    };
    const session = (message: SessionMessage) => sessionAfter(model.session, message);
    return AppMessage.match(message, {
      // A navigation inside the shell asks again whether the session still exists: once the stream has settled on
      // Offline nothing else would notice a session that ended on the server (story 66 follow-up, real-server run).
      ChangedRoute: ({ route }) => {
        const step = guarded({ ...model, route, menuOpen: false });
        return model.session._tag === "Authenticated" ? step.run(FetchSession.make()) : step;
      },
      // A first answer starts the stream at Connecting; a later one (asked after a drop) leaves the dot as it is.
      SucceededFetchSession: (m) =>
        guarded({
          ...model,
          session: session(m),
          connection: model.session._tag === "Authenticated" ? model.connection : "Connecting",
        }),
      FailedFetchSession: (m) => {
        const signedIn = model.session._tag === "Authenticated";
        // A signed-in person whose session the server no longer knows: the session ended, and the guard says so on
        // the sign-in page. A failure to ask keeps the shell: only the server's "nobody" ends a session.
        if (signedIn && m.reason === "anonymous") {
          return guarded({
            ...model,
            session: session(m),
            menuOpen: false,
            ended: true,
            signOutFailed: false,
            askOpen: false,
          });
        }
        return signedIn ? model : guarded({ ...model, session: session(m) });
      },
      // The sign-in page's own Command: it keeps refusals and failures on the page.
      SucceededSignIn: () => model,
      FailedSignIn: () => model,
      SignedIn: ({ session }) => {
        const next: AppModel = {
          ...model,
          session: Session.Authenticated({ session }),
          connection: "Connecting",
          ended: false,
          signOutFailed: false,
          askOpen: false,
        };
        if (model.route._tag !== "Invite") return guarded(next);
        // Story 105: signed in by a link. The guard keeps the invite route for a signed-in visitor, so go to the new
        // role's first screen at once: no frame of the signed-in invite state for the account just signed in.
        const home = surfaces[session.role].first();
        return $.set({ ...next, route: home }).run(Router.replace(AppRoute, home).pipe(Command.asNoop));
      },
      ClickedRetrySession: () => $.evolve({ session: Session.Loading() }).run(FetchSession.make()),
      CompletedSignOut: (m) =>
        guarded({ ...model, session: session(m), menuOpen: false, ended: true, signOutFailed: false, askOpen: false }),
      // The session may already be gone on the server: ask, so an anonymous answer leads to the sign-in page.
      FailedSignOut: () => $.evolve({ signOutFailed: true }).run(FetchSession.make()),
      // While the stream is down each poll (and the refetch on reconnect) also asks for the session: a 401 on the
      // stream reads as down, and a dot already Offline changes no more, so this is how an ended session is seen.
      // Story 107: the run trace's job is refetched, coalesced, on a notice that names it, a poll or a reconnect.
      RequestedRefetch: ({ reason, jobId }) => {
        const traced =
          model.route._tag === "ConsoleTraceJob" && (reason !== "notice" || jobId === model.route.params.jobId)
            ? [RefetchTrace.make({ jobId: model.route.params.jobId })]
            : [];
        return model.session._tag === "Authenticated" && reason !== "notice"
          ? $.run(RefetchExports.make(), FetchSession.make(), ...traced)
          : $.run(RefetchExports.make(), ...traced);
      },
      // The stream dropped: a 401 reads as down like any failure, so ask whether the session still exists.
      ChangedConnection: ({ connection }) =>
        model.session._tag === "Authenticated" && (connection === "Reconnecting" || connection === "Offline")
          ? $.evolve({ connection }).run(FetchSession.make())
          : $.evolve({ connection }),
      RequestedOpenMenu: () => $.evolve({ menuOpen: true }),
      RequestedCloseMenu: () => $.evolve({ menuOpen: false }),
      PickedSignOut: () => $.evolve({ menuOpen: false, signOutFailed: false }).run(SignOut.make()),
      ClickedAsk: () => $.evolve({ askOpen: !model.askOpen }),
      // The panel hides while the focus may be inside it: the focus goes back to "Ask".
      ClosedAsk: () =>
        $.evolve({ askOpen: false }).run(HtmlCommand.focus(AskToggle, () => AppMessage.CompletedFocusAsk())),
      CompletedFocusAsk: () => model,
      RequestedHome: () =>
        model.session._tag === "Authenticated"
          ? $.run(Router.replace(AppRoute, surfaces[model.session.session.role].first()).pipe(Command.asNoop))
          : model,
    });
  },
  subscriptions: ({ model }) => [
    Router.subscription(AppRoute, model.route, (route) => AppMessage.ChangedRoute({ route })),
    // Not on an invite link: that page shows no export, and a sign-out may follow.
    model.session._tag === "Authenticated" && model.route._tag !== "Invite" && refreshSubscription,
  ],
  head: ({ model }) => [Head.title(titleOf(model)), HtmlHead.lang("en")],
  view,
});

/**
 * The root with its domain Layers: the session Commands, the refetch and the update feed. What they need is left open:
 * `ApiClient`, a platform Layer the entry module provides and a whole-app test swaps for a fake server.
 */
export const App = AppNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      FetchSession.layer,
      SignIn.layer,
      SignOut.layer,
      AcceptInvite.layer,
      CheckInviteAccount.layer,
      RefetchExports.layer,
      RefetchTrace.layer,
      UpdateFeed.layer,
    ),
  ),
);
