/**
 * The auth group (story 24, REQ-130, INV-17, INV-18): sign-in and sign-out.
 *
 * Sign-in reads only `name` and `password` (the payload Schema drops any other key, so a role or a user id in the body
 * is ignored); the principal is the users table's. A wrong password and an unknown name are the same field-free
 * `SignInRefused` (401), with no cookie. On success the session cookie is written (`HttpOnly; SameSite=Lax; Path=/`,
 * `Secure` and the `__Host-` name when cookies are secure) and the body is the `session` export, through the Outbox.
 *
 * Failed sign-ins are throttled (story 96, REQ-577 to REQ-580, AD-17, AD-25 rule 6): 5 failures for one name from one
 * client address, or 20 failures from one client address, in a 15-minute window, refuse further sign-ins of that pair
 * (or that address) until the window passes, even with the right password. The refusal is the field-free
 * `SignInThrottled` (429) with `Retry-After` in whole seconds. It is decided before the name is looked up or a password
 * hashed, so a known and an unknown name get the same answer. No name alone is ever limited. Only a `SignInRefused`
 * counts; a success resets nothing. The counts are Effect's `RateLimiter` over its memory store: one per server
 * process, forgotten at restart.
 *
 * The client address is the connection's peer, except when the peer is the local proxy (a loopback address, the box's
 * Caddy): then it is the last `X-Forwarded-For` entry, which that proxy wrote (REQ-580). The throttle counts an IPv4
 * client by that address and an IPv6 client by its /64 prefix, because one IPv6 client can use any address in its /64;
 * an IPv4-mapped IPv6 address is its IPv4 address (story 98, REQ-583).
 *
 * Accepted limit: sign-ins in flight at the same moment are all checked before any of their failures is counted, so a
 * burst may run a few past a limit once.
 *
 * Sign-out runs behind `Session`; it revokes the session the cookie names and expires the cookie (204).
 *
 * Sign-in by invite (story 105, REQ-616 to REQ-626, AD-25 rule 6, INV-17): the body's `token` is checked by
 * `verifyInvite` under the key for invites only, against `PUBLIC_ORIGIN` and `INVITES_NOT_BEFORE`; a good token gives
 * the named user a session of 12 hours that no refresh moves past (`signInByInvite`). Every refusal (the switch off, a
 * malformed, forged, expired, revoked or foreign token, an unknown user) is the same `SignInRefused` a failed sign-in
 * gets, and counts against the address rule of the throttle (20 in 15 minutes); no name is known before the MAC holds,
 * so the pair rule is not used. An exhausted address gets `SignInThrottled` before the token is read. One log line per
 * good use names the user, the label and the link's expiry; the token is never logged, echoed or kept.
 *
 * Both sign-in endpoints take a JSON body only (AD-25 rule 6): another content type is the framework's 415 (no handler
 * runs), and a request with none, which the framework would read as JSON, is refused here as `SignInRefused` before any
 * password or token work and is not counted. No CORS header is sent anywhere.
 */
import { createHash } from "node:crypto";
import { AuthService } from "@kernel/auth/AuthService";
import { verifyInvite } from "@kernel/auth/invite/inviteToken";
import { sessionCookieNames } from "@kernel/auth/policy/cookies";
import { AuthConfig } from "@kernel/config/AuthConfig";
import { InviteConfig } from "@kernel/config/InviteConfig";
import { SignInRefused, SignInThrottled } from "@kernel/domain/api/errors";
import { Outbox } from "@kernel/kernel/outbox/Outbox";
import { ReceiptApi } from "@kernel/receipts/api";
import { Clock, Duration, Effect, Layer, Option, Redacted, Result } from "effect";
import { HttpEffect, HttpServerRequest, HttpServerResponse } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import { IpNetwork, NetAddress } from "effect/net";
import { RateLimiter } from "effect/persistence";
import { clearSessionCookies, cookieHeader, principalOf, tokenIn, writeSessionCookie } from "./session.js";

/** The throttle's window and limits (AD-25 rule 6). */
export const SIGN_IN_WINDOW = Duration.minutes(15);
export const FAILURES_PER_NAME_AND_ADDRESS = 5;
export const FAILURES_PER_ADDRESS = 20;

/** The local proxy: a peer on a loopback address. IPv4-mapped peers are made IPv4 first. */
const LOCAL_PROXY = [IpNetwork.fromStringUnsafe("127.0.0.0/8"), IpNetwork.fromStringUnsafe("::1/128")];

/** One IPv6 client: the length of the prefix it is counted by (AD-25 rule 6). */
const IPV6_CLIENT_PREFIX = 64;

const parseIp = (input: string | undefined): NetAddress.IpAddress | undefined => {
  if (input === undefined) return undefined;
  const trimmed = input.trim();
  const bare = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  const ip = NetAddress.ipFromString(bare);
  return Result.isSuccess(ip) ? NetAddress.toCanonical(ip.success) : undefined;
};

/** The address the server trusts as the client's (REQ-580): the peer's, or the local proxy's forwarded one. */
const trustedAddressOf = (request: HttpServerRequest.HttpServerRequest): NetAddress.IpAddress | undefined => {
  const peer = parseIp(Option.getOrUndefined(request.peerAddress));
  if (peer === undefined || !LOCAL_PROXY.some((network) => IpNetwork.contains(network, peer))) return peer;
  return parseIp(request.headers["x-forwarded-for"]?.split(",").at(-1)) ?? peer;
};

/**
 * The client address of a request (REQ-580): the peer's, or, when the peer is the local proxy, the last
 * `X-Forwarded-For` entry. A request with no peer (an in-process call) is `unknown`; a forwarded value that is not an
 * address leaves the peer's.
 */
export const clientAddressOf = (request: HttpServerRequest.HttpServerRequest): string => {
  const address = trustedAddressOf(request);
  return address === undefined ? "unknown" : NetAddress.formatIp(address);
};

/**
 * The client the throttle counts (REQ-583): an IPv4 client address as it is, an IPv6 one as its /64 prefix
 * (`2001:db8:1:2::/64`). The address is already canonical, so an IPv4-mapped one is IPv4 here.
 */
export const countedClientOf = (request: HttpServerRequest.HttpServerRequest): string => {
  const address = trustedAddressOf(request);
  if (address === undefined) return "unknown";
  return NetAddress.isIpv6Address(address)
    ? IpNetwork.format(IpNetwork.fromAddressUnsafe(address, IPV6_CLIENT_PREFIX))
    : NetAddress.formatIp(address);
};

/**
 * The limiter's keys, by the counted client (an address or a /64 prefix; neither holds a `|`). The name is lowered, as
 * the users table's lookup lowers it, so no change of case reaches the same user under a fresh count; and digested, so a
 * key has a fixed size whatever the name's length.
 */
const addressKey = (client: string) => `sign-in|address|${client}`;
const pairKey = (client: string, name: string) =>
  `sign-in|pair|${client}|${createHash("sha256").update(name.toLowerCase()).digest("hex")}`;

/**
 * The sign-in throttle over a `RateLimiter`. With a name, both rules; without one (an invite, whose name is attacker
 * text until its MAC holds), the address rule alone.
 */
const makeThrottle = Effect.gen(function* () {
  const limiter = yield* RateLimiter.RateLimiter;
  const rules = (client: string, name: string | undefined) =>
    name === undefined
      ? [{ key: addressKey(client), limit: FAILURES_PER_ADDRESS }]
      : [
          { key: pairKey(client, name), limit: FAILURES_PER_NAME_AND_ADDRESS },
          { key: addressKey(client), limit: FAILURES_PER_ADDRESS },
        ];
  const consume = (key: string, limit: number, tokens: number) =>
    limiter.consume({ algorithm: "fixed-window", onExceeded: "fail", window: SIGN_IN_WINDOW, limit, key, tokens });

  return {
    /** The seconds until every exhausted rule's window passes, or none when no rule is exhausted. Counts nothing. */
    check: (client: string, name?: string) =>
      Effect.gen(function* () {
        let wait: Duration.Duration | undefined;
        for (const { key, limit } of rules(client, name)) {
          // Zero tokens reads the window's count and its time left without taking any.
          const read = yield* consume(key, limit, 0);
          if (read.remaining <= 0) wait = wait === undefined ? read.resetAfter : Duration.max(wait, read.resetAfter);
        }
        return wait === undefined
          ? Option.none<number>()
          : Option.some(Math.max(1, Math.ceil(Duration.toSeconds(wait))));
      }).pipe(Effect.orDie),
    /** Counts one failed sign-in against the pair (when a name is given) and the counted client. */
    fail: (client: string, name?: string) =>
      Effect.forEach(rules(client, name), ({ key, limit }) =>
        consume(key, limit, 1).pipe(
          // A rule already full (sign-ins in flight together) stays full: nothing more to count.
          Effect.catchTag("RateLimiterError", (error) =>
            error.reason._tag === "RateLimitExceeded" ? Effect.void : Effect.die(error),
          ),
        ),
      ).pipe(Effect.asVoid),
  };
});

/** Refuses with `SignInThrottled` and `Retry-After: seconds`; the header is set on the encoded error response. */
const throttled = (seconds: number) =>
  Effect.andThen(
    HttpEffect.appendPreResponseHandler((_request, response) =>
      Effect.succeed(HttpServerResponse.setHeader(response, "retry-after", String(seconds))),
    ),
    Effect.fail(new SignInThrottled()),
  );

/**
 * A body with no `content-type`: the framework decodes it as JSON, but a JSON body only is taken (AD-25 rule 6). Any
 * other type present never reaches a handler (415).
 */
const noContentType = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  return request.headers["content-type"] === undefined;
});

/** The group over a `RateLimiter` the caller provides. */
export const AuthGroupOverLimiter = HttpApiBuilder.group(ReceiptApi, "auth", (handlers) =>
  Effect.gen(function* () {
    const auth = yield* AuthService;
    const config = yield* AuthConfig;
    const invites = yield* InviteConfig;
    const outbox = yield* Outbox;
    const throttle = yield* makeThrottle;
    const names = sessionCookieNames(config.cookieSecure);
    const writeName = names[0] ?? "session";

    return handlers
      .handle("signIn", ({ payload }) =>
        Effect.gen(function* () {
          if (yield* noContentType) return yield* new SignInRefused();
          const client = countedClientOf(yield* HttpServerRequest.HttpServerRequest);
          const wait = yield* throttle.check(client, payload.name);
          if (Option.isSome(wait)) return yield* throttled(wait.value);
          const signedIn = yield* auth
            .signIn({ name: payload.name, password: payload.password })
            .pipe(
              Effect.catchTag("SignInRefused", () =>
                Effect.andThen(throttle.fail(client, payload.name), Effect.fail(new SignInRefused())),
              ),
            );
          // A session export that does not build is a server fault, not a refusal of the caller. The session just
          // created is revoked first, so no valid session outlives a 500 that carried no cookie.
          const session = yield* outbox.export("session", principalOf(signedIn.principal)).pipe(
            Effect.onError(() => auth.signOut(signedIn.session.id)),
            Effect.orDie,
          );
          yield* writeSessionCookie(writeName, signedIn.token, signedIn.session.expiresAt, config.cookieSecure);
          return session;
        }),
      )
      .handle("invite", ({ payload }) =>
        Effect.gen(function* () {
          if (yield* noContentType) return yield* new SignInRefused();
          const client = countedClientOf(yield* HttpServerRequest.HttpServerRequest);
          const wait = yield* throttle.check(client);
          if (Option.isSome(wait)) return yield* throttled(wait.value);
          const refuse = Effect.andThen(throttle.fail(client), Effect.fail(new SignInRefused()));

          if (!invites.enabled || Option.isNone(invites.publicOrigin)) return yield* refuse;
          const now = new Date(yield* Clock.currentTimeMillis);
          const claims = verifyInvite(payload.token, {
            secret: Redacted.value(config.secret),
            origin: invites.publicOrigin.value,
            now,
            notBefore: invites.notBefore,
          });
          if (Option.isNone(claims)) return yield* refuse;

          const signedIn = yield* auth
            .signInByInvite(claims.value.user)
            .pipe(Effect.catchTag("SignInRefused", () => refuse));
          const session = yield* outbox.export("session", principalOf(signedIn.principal)).pipe(
            Effect.onError(() => auth.signOut(signedIn.session.id)),
            Effect.orDie,
          );
          yield* writeSessionCookie(writeName, signedIn.token, signedIn.session.expiresAt, config.cookieSecure);
          // After the MAC held: the user and the label are the CLI's, not the caller's. Never the token.
          yield* Effect.logInfo("invite sign-in").pipe(
            Effect.annotateLogs({
              user: signedIn.principal.name,
              label: claims.value.label,
              expiresAt: new Date(claims.value.expiresAt * 1000).toISOString(),
            }),
          );
          return session;
        }),
      )
      .handle("signOut", () =>
        Effect.gen(function* () {
          const token = tokenIn(yield* cookieHeader, names);
          if (Option.isSome(token)) {
            // `Session` validated this token a moment ago; a token refused now has nothing left to revoke.
            const authenticated = yield* Effect.option(auth.authenticate(token.value));
            if (Option.isSome(authenticated)) yield* auth.signOut(authenticated.value.session.id);
          }
          yield* clearSessionCookies(names, config.cookieSecure);
        }),
      );
  }),
);

/** The group with its throttle's counts in this process's memory. */
export const AuthGroupLive = AuthGroupOverLimiter.pipe(
  Layer.provide(RateLimiter.layer.pipe(Layer.provide(RateLimiter.layerStoreMemory))),
);
