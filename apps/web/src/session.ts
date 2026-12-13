/**
 * The session (story 31, AD-17): where the app stands with the server, and the Commands that ask it. The principal is
 * the server's: the app reads it from the `session` export and never names one. A 401 from the `session` export means
 * nobody is signed in: `Anonymous`, not a failure. The shell (story 66) holds the state and draws it.
 */
import { NoSession, SignInThrottled } from "@kernel/domain/api/errors";
import { SessionExport } from "@kernel/domain/messages/out/exports/session";
import { ReceiptApi } from "@kernel/receipts/api";
import { Clock, Effect, Layer, Redacted, Result, Schema } from "effect";
import type { HttpClientResponse } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { Command, UiSchema } from "effect/ui";
import { ApiClient } from "./api/client.js";
import { Failure, projectFailure, settleCommand, statusOf } from "./api/failure.js";

// MODEL

export const Session = UiSchema.TaggedEnum({
  Loading: {},
  Anonymous: {},
  Authenticated: { session: SessionExport },
  /** The server could not be asked. Never a redirect: the shell offers to try again. */
  Unreachable: { failure: Failure },
});
export type Session = typeof Session.Type;

/**
 * The server paused sign-ins (story 96's 429, story 97): in how many whole minutes, rounded up, it takes one again.
 * `null` when `Retry-After` is missing or unreadable; at least 1 when it is due now or past. The same for every name.
 */
export const SignInPaused = Schema.TaggedStruct("Paused", { minutes: Schema.NullOr(Schema.Int) });
export type SignInPaused = typeof SignInPaused.Type;

/**
 * The minutes a `Retry-After` value names from `nowMillis`: whole seconds or an HTTP date (RFC 9110, 10.2.3).
 */
export const minutesUntil = (retryAfter: string | undefined, nowMillis: number): number | null => {
  const value = retryAfter?.trim() ?? "";
  const seconds = /^\d+$/.test(value) ? Number(value) : (Date.parse(value) - nowMillis) / 1000;
  return Number.isFinite(seconds) ? Math.max(1, Math.ceil(seconds / 60)) : null;
};

// MESSAGES

/** As a field record, so the issuing component spreads them into its own message union. */
export const sessionMessageFields = {
  SucceededFetchSession: { session: SessionExport },
  FailedFetchSession: { reason: Schema.Union([Schema.Literal("anonymous"), Failure]) },
  SucceededSignIn: { session: SessionExport },
  FailedSignIn: { reason: Schema.Union([Schema.Literal("refused"), SignInPaused, Failure]) },
  CompletedSignOut: {},
  /** The server did not end the session: the person stays signed in, and the shell says the sign-out failed. */
  FailedSignOut: { failure: Failure },
} as const;
export const SessionMessage = UiSchema.TaggedEnum(sessionMessageFields);
export type SessionMessage = typeof SessionMessage.Type;

/** A 401 on the `session` export: the middleware's `NoSession`, decoded or as a bare status. */
const isNoSession = (error: unknown): boolean => error instanceof NoSession || statusOf(error) === 401;

// COMMANDS

/** `recordExport.session`: who is signed in. 401 is `anonymous`. */
export class FetchSession extends Command.Service<FetchSession>()("@kernel/web/FetchSession", {
  success: SessionMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient;
      return () =>
        client.recordExport.session().pipe(
          Effect.map((session) => SessionMessage.SucceededFetchSession({ session })),
          settleCommand(
            (error) =>
              SessionMessage.FailedFetchSession({ reason: isNoSession(error) ? "anonymous" : projectFailure(error) }),
            () => SessionMessage.FailedFetchSession({ reason: Failure.Unexpected() }),
          ),
        );
    }),
  );
}

/**
 * The client's own decoder of `auth.signIn`'s responses. The call asks for the response itself so that a throttled
 * sign-in still has its `Retry-After`: the decoded `SignInThrottled` is field-free (AD-18).
 */
const decodeSignIn = HttpApiClient.decodeResponse(ReceiptApi, { group: "auth", endpoint: "signIn" });

/**
 * The message a sign-in's response leads to. A 401 is a refusal by its status, even when its body does not decode;
 * every other answer goes through the client's decoder, and only its `SignInThrottled` is a pause.
 */
const signInAnswer = (response: HttpClientResponse.HttpClientResponse) =>
  Effect.gen(function* () {
    if (response.status === 401) return SessionMessage.FailedSignIn({ reason: "refused" });
    const decoded = yield* Effect.result(decodeSignIn(response));
    if (Result.isSuccess(decoded)) return SessionMessage.SucceededSignIn({ session: decoded.success });
    // Only the declared `SignInThrottled` is a pause: a 429 from anything else stays a collapsed failure.
    if (decoded.failure instanceof SignInThrottled) {
      const now = yield* Clock.currentTimeMillis;
      const minutes = minutesUntil(response.headers["retry-after"], now);
      return SessionMessage.FailedSignIn({ reason: SignInPaused.make({ minutes }) });
    }
    return yield* Effect.fail(decoded.failure);
  });

/**
 * `auth.signIn`. The password is redacted wherever the message log records the Command's args. A 401 is `refused`, a
 * 429 is `Paused` with the minutes its `Retry-After` names.
 */
export class SignIn extends Command.Service<SignIn>()("@kernel/web/SignIn", {
  args: { name: Schema.NonEmptyString, password: Schema.Redacted(Schema.NonEmptyString) },
  success: SessionMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient;
      return ({ name, password }) =>
        client.auth
          .signIn({ payload: { name, password: Redacted.value(password) }, responseMode: "response-only" })
          .pipe(
            Effect.flatMap(signInAnswer),
            settleCommand(
              (error) => SessionMessage.FailedSignIn({ reason: projectFailure(error) }),
              () => SessionMessage.FailedSignIn({ reason: Failure.Unexpected() }),
            ),
          );
    }),
  );
}

/**
 * `auth.signOut`. Only the server's answer ends the session: its cookie is `httpOnly`, so the app cannot drop it. A
 * failure of any kind is `FailedSignOut`, and the person stays signed in.
 */
export class SignOut extends Command.Service<SignOut>()("@kernel/web/SignOut", { success: SessionMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient;
      return () =>
        client.auth.signOut().pipe(
          Effect.as(SessionMessage.CompletedSignOut()),
          settleCommand(
            (error) => SessionMessage.FailedSignOut({ failure: projectFailure(error) }),
            () => SessionMessage.FailedSignOut({ failure: Failure.Unexpected() }),
          ),
        );
    }),
  );
}

/** The three Commands over the browser's client: what the shell provides with `Component.provide`. */
export const sessionCommandsLayer = Layer.mergeAll(FetchSession.layer, SignIn.layer, SignOut.layer).pipe(
  Layer.provide(ApiClient.layer),
);

// STATE — pure, so the shell's `update` and its tests share one answer

/** The state a session message leads to, from the state before it. */
export const sessionAfter = (current: Session, message: SessionMessage): Session => {
  switch (message._tag) {
    case "SucceededFetchSession":
    case "SucceededSignIn":
      return Session.Authenticated({ session: message.session });
    case "FailedFetchSession":
      return message.reason === "anonymous" ? Session.Anonymous() : Session.Unreachable({ failure: message.reason });
    case "FailedSignIn":
      // A refused or paused sign-in leaves nobody signed in; the sign-in page shows why.
      return message.reason === "refused" || message.reason._tag === "Paused"
        ? Session.Anonymous()
        : Session.Unreachable({ failure: message.reason });
    case "CompletedSignOut":
      return Session.Anonymous();
    case "FailedSignOut":
      return current;
  }
};
