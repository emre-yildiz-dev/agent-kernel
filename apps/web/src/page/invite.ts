/**
 * The invite page (story 105, REQ-620, REQ-621, AD-25 rule 6, AD-17): `/invite#<token>`. The token travels in the URL's
 * fragment, so it reaches no access log, referrer or link preview; this page posts it in a request body and nowhere
 * else.
 *
 * One Command, `AcceptInvite`, reads the fragment from the Router's location, clears it at once by replacing the entry
 * with `/invite` (the Router writes `history.replaceState` in the browser), and only then posts the token to
 * `auth.invite`. The token so never enters a message, the Model or a route, and the message log cannot hold it. An empty
 * fragment is refused without a request.
 *
 * The root mounts `InvitePage` only for an anonymous visitor, after the session has answered. On success the page
 * emits `SignedIn` with the session the server answered, as the sign-in page does; a refusal shows one sentence and a
 * link to sign in.
 *
 * A visitor already signed in gets `InviteSignedInPage` instead (story 105 follow-up). Its Command,
 * `CheckInviteAccount`, takes the signed-in name only, reads the fragment without clearing it, decodes the token's
 * unsigned payload part (base64url JSON, field `u`) and answers with a tag alone: `SameAccount` or `OtherAccount`.
 * The link of the account already signed in sends the person home, which replaces the URL and drops the fragment;
 * nothing is posted. The link of another account shows whose session this is and one button, "Sign out and use this
 * link": the root signs out through `SignOut`, and once nobody is signed in `InvitePage` runs `AcceptInvite` with the
 * fragment still in place. A forged payload can at worst send a signed-in person home: the server verifies every
 * token posted.
 */

import { SignInThrottled } from "@kernel/domain/api/errors";
import { SessionExport } from "@kernel/domain/messages/out/exports/session";
import { Role } from "@kernel/domain/vocabulary";
import { ReceiptApi } from "@kernel/receipts/api";
import { Clock, Effect, Option, Result, Schema } from "effect";
import { Base64Url } from "effect/encoding";
import type { HttpClientResponse } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { Command, Router, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ApiClient } from "../api/client.js";
import { Failure, failureCopy, projectFailure, settleCommand } from "../api/failure.js";
import { AppRoute } from "../routes.js";
import { minutesUntil, SignInPaused } from "../session.js";
import { banner, brand, loadingView } from "../ui/shell.js";
import { pausedCopy } from "./signIn.js";

// MESSAGES

export const InviteMessage = UiSchema.TaggedEnum({
  SucceededInvite: { session: SessionExport },
  FailedInvite: { reason: Schema.Union([Schema.Literal("refused"), SignInPaused, Failure]) },
});
export type InviteMessage = typeof InviteMessage.Type;

/** What the page tells the root: the server took the link and sent this session. */
export const InviteEvents = UiSchema.TaggedEnum({ SignedIn: { session: SessionExport } });

// COMMAND

const decodeInvite = HttpApiClient.decodeResponse(ReceiptApi, { group: "auth", endpoint: "invite" });

/** A 401 is a refusal by its status; a declared `SignInThrottled` is a pause; anything else a failure. */
const inviteAnswer = (response: HttpClientResponse.HttpClientResponse) =>
  Effect.gen(function* () {
    if (response.status === 401) return InviteMessage.FailedInvite({ reason: "refused" });
    const decoded = yield* Effect.result(decodeInvite(response));
    if (decoded._tag === "Success") return InviteMessage.SucceededInvite({ session: decoded.success });
    if (decoded.failure instanceof SignInThrottled) {
      const now = yield* Clock.currentTimeMillis;
      const minutes = minutesUntil(response.headers["retry-after"], now);
      return InviteMessage.FailedInvite({ reason: SignInPaused.make({ minutes }) });
    }
    return yield* Effect.fail(decoded.failure);
  });

/**
 * Takes the fragment, clears it, posts it. No args: the token never leaves this body. The fragment is cleared before
 * the request is sent, so the address bar does not hold it while the answer is awaited.
 */
export class AcceptInvite extends Command.Service<AcceptInvite>()("@kernel/web/AcceptInvite", {
  success: InviteMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient;
      const router = yield* Router.Router;
      return () =>
        Effect.gen(function* () {
          const token = router.location().hash.replace(/^#/, "");
          yield* router.replace(AppRoute.Invite());
          if (token.length === 0) return InviteMessage.FailedInvite({ reason: "refused" });
          const response = yield* client.auth.invite({ payload: { token }, responseMode: "response-only" });
          return yield* inviteAnswer(response);
        }).pipe(
          settleCommand(
            (error) => InviteMessage.FailedInvite({ reason: projectFailure(error) }),
            () => InviteMessage.FailedInvite({ reason: Failure.Unexpected() }),
          ),
        );
    }),
  );
}

// MODEL

export const InviteStatus = UiSchema.TaggedEnum({
  Accepting: {},
  Refused: {},
  Paused: { minutes: Schema.NullOr(Schema.Int) },
  Failed: { failure: Failure },
});
export type InviteStatus = typeof InviteStatus.Type;

export const InviteModel = Schema.Struct({ status: InviteStatus });
export type InviteModel = typeof InviteModel.Type;

// VIEW

type H = Html.H<InviteMessage>;

const statusView = (h: H, status: InviteStatus) => {
  switch (status._tag) {
    case "Accepting":
      return loadingView(h);
    case "Refused":
      return banner(h, { tone: "reject", icon: "alert", role: "alert", text: "This link does not work." });
    case "Paused":
      return banner(h, { tone: "reject", icon: "clock", role: "alert", text: pausedCopy(status.minutes) });
    case "Failed":
      return banner(h, {
        tone: "reject",
        icon: "alert",
        role: "alert",
        text: status.failure._tag === "Offline" ? "The server could not be reached." : failureCopy(status.failure),
      });
  }
};

// COMPONENT

/** The page without its Command's Layer: the root provides `AcceptInvite`; a test may provide it over a fake server. */
export const InvitePage = Html.component({
  name: "InvitePage",
  props: Schema.Struct({}),
  model: InviteModel,
  message: InviteMessage,
  events: InviteEvents,
}).make({
  init: ($) => $.set({ status: InviteStatus.Accepting() }).run(AcceptInvite.make()),
  update: ($, message) =>
    InviteMessage.match(message, {
      SucceededInvite: ({ session }) => $.set($.model).emit(InviteEvents.SignedIn({ session })),
      FailedInvite: ({ reason }) =>
        $.evolve({
          status:
            reason === "refused"
              ? InviteStatus.Refused()
              : reason._tag === "Paused"
                ? InviteStatus.Paused({ minutes: reason.minutes })
                : InviteStatus.Failed({ failure: reason }),
        }),
    }),
  view: (h, model) =>
    h.main
      .class("signin")
      .children(
        h.div
          .class("signin-panel")
          .children(
            h.div.class("signin-brand").children(brand(h), h.span.class("muted").children("agent kernel")),
            h.h1.class("view-title").children("Invite link"),
            statusView(h, model.status),
            model.status._tag === "Accepting"
              ? null
              : h.p.class("small").children(h.a.attr("href", AppRoute.SignIn.href()).children("Sign in")),
          ),
      ),
});

// SIGNED IN ALREADY (story 105 follow-up)

export const InviteSignedInMessage = UiSchema.TaggedEnum({
  SameAccount: {},
  OtherAccount: {},
  ClickedSignOut: {},
});
export type InviteSignedInMessage = typeof InviteSignedInMessage.Type;

/** What the page tells the root: sign out so the link can be used, or the link is this account's own, so go home. */
export const InviteSignedInEvents = UiSchema.TaggedEnum({ RequestedSignOut: {}, SameAccount: {} });

/** The part of the token's unsigned payload this page reads: the stored user name. */
const decodeInviteUser = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ u: Schema.NonEmptyString })));

/** The user a token's payload part names, if it decodes; nothing is verified here, the server does that. */
export const inviteUserOf = (fragment: string): Option.Option<string> => {
  const payloadPart = fragment.replace(/^#/, "").split(".")[0] ?? "";
  if (payloadPart.length === 0) return Option.none();
  const text = Base64Url.decodeString(payloadPart);
  if (Result.isFailure(text)) return Option.none();
  return Option.map(decodeInviteUser(text.success), ({ u }) => u);
};

/**
 * Whose link the fragment holds, against the signed-in `name`. It reads the fragment and leaves it in place for
 * `AcceptInvite`; the answer is a tag alone, so the token never enters a message. Any failure is `OtherAccount`.
 */
export class CheckInviteAccount extends Command.Service<CheckInviteAccount>()("@kernel/web/CheckInviteAccount", {
  args: { name: Schema.NonEmptyString },
  success: InviteSignedInMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const router = yield* Router.Router;
      return ({ name }) =>
        Effect.sync(() =>
          Option.match(inviteUserOf(router.location().hash), {
            onNone: () => InviteSignedInMessage.OtherAccount(),
            onSome: (user) =>
              user === name ? InviteSignedInMessage.SameAccount() : InviteSignedInMessage.OtherAccount(),
          }),
        ).pipe(Effect.catchDefect(() => Effect.succeed(InviteSignedInMessage.OtherAccount())));
    }),
  );
}

export const InviteSignedInModel = Schema.Struct({
  checked: Schema.Boolean,
  /** The button was pressed: one sign-out at a time, or a late second one could end the invite's new session. */
  signingOut: Schema.Boolean,
});
export type InviteSignedInModel = typeof InviteSignedInModel.Type;

/**
 * The invite link opened by someone already signed in. The root passes the session's name and role and whether its
 * sign-out failed; it signs out on `RequestedSignOut` and goes home on `SameAccount`.
 */
export const InviteSignedInPage = Html.component({
  name: "InviteSignedInPage",
  props: Schema.Struct({ name: Schema.NonEmptyString, role: Role, signOutFailed: Schema.Boolean }),
  model: InviteSignedInModel,
  message: InviteSignedInMessage,
  events: InviteSignedInEvents,
}).make({
  init: ($) => $.set({ checked: false, signingOut: false }).run(CheckInviteAccount.make({ name: $.props.name })),
  update: ($, message) =>
    InviteSignedInMessage.match(message, {
      SameAccount: () => $.set($.model).emit(InviteSignedInEvents.SameAccount()),
      OtherAccount: () => $.evolve({ checked: true }),
      // While a sign-out is in flight a click does nothing; after a failure (the root says so) it retries.
      ClickedSignOut: () =>
        $.model.signingOut && !$.props.signOutFailed
          ? $.model
          : $.evolve({ signingOut: true }).emit(InviteSignedInEvents.RequestedSignOut()),
    }),
  view: (h, model) =>
    h.main.class("signin").children(
      h.div.class("signin-panel").children(
        h.div.class("signin-brand").children(brand(h), h.span.class("muted").children("agent kernel")),
        ...(model.checked
          ? [
              h.h1.class("view-title").children("Invite link"),
              h.p.children(`Signed in as ${h.props.name} (${h.props.role}).`),
              h.props.signOutFailed
                ? banner(h, {
                    tone: "reject",
                    icon: "alert",
                    role: "alert",
                    text: "The sign-out failed. You are still signed in.",
                  })
                : null,
              h.button
                .class("btn btn--block")
                .attr("type", "button")
                .disabled(model.signingOut && !h.props.signOutFailed)
                .on("click", InviteSignedInMessage.ClickedSignOut())
                .children("Sign out and use this link"),
            ]
          : [loadingView(h)]),
      ),
    ),
});
