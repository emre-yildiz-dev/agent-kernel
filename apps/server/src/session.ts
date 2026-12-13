/**
 * The `Session` middleware (story 24, REQ-273, INV-17, INV-18, AD-17): the principal comes from the session cookie
 * and from nothing else.
 *
 * For every endpoint behind `Session` it reads the session cookie (the names of `sessionCookieNames`, preferred
 * first), has `@kernel/auth` validate the token, and maps the auth principal to the domain's (`userId`, `role`; the
 * name stays in `auth.users`). No cookie, an empty one, a forged, tampered, expired or signed-out token are all the
 * same field-free `NoSession` (401). Then the endpoint's `Roles` annotation is read: a role it does not name is
 * `RoleRefused` (403), and an endpoint with no `Roles` refuses every role (fail closed). Only then does the handler
 * run, with `CurrentPrincipal` provided.
 *
 * When validation moved the session's expiry (the rolling window), the cookie is written again with the new expiry,
 * on whatever response the handler gives.
 */
import { AuthService } from "@kernel/auth/AuthService";
import { readCookie, sessionCookieNames } from "@kernel/auth/policy/cookies";
import type { Principal as AuthPrincipal } from "@kernel/auth/Role";
import { AuthConfig } from "@kernel/config/AuthConfig";
import { NoSession, RoleRefused } from "@kernel/domain/api/errors";
import { Roles } from "@kernel/domain/api/roles";
import { CurrentPrincipal, type Principal, Session } from "@kernel/domain/api/session";
import { UserId } from "@kernel/domain/ids";
import type { Role } from "@kernel/domain/vocabulary";
import { Context, Effect, Layer, Option } from "effect";
import { HttpEffect, HttpServerRequest, HttpServerResponse } from "effect/http";

/** The cookie's attributes besides its expiry: `HttpOnly; SameSite=Lax; Path=/`, `Secure` when cookies are secure. */
export const cookieAttributes = (secure: boolean) => ({ httpOnly: true, sameSite: "lax", path: "/", secure }) as const;

/** The token in a Cookie header, under the names to try; none when absent or empty. */
export const tokenIn = (header: string, names: ReadonlyArray<string>): Option.Option<string> => {
  const value = readCookie(header, names);
  return value === null || value === "" ? Option.none() : Option.some(value);
};

/** The request's Cookie header, "" when it has none. */
export const cookieHeader = Effect.map(HttpServerRequest.HttpServerRequest, (request) => {
  const header = request.headers.cookie;
  return typeof header === "string" ? header : "";
});

/** Writes the session cookie on the response about to be sent. */
export const writeSessionCookie = (name: string, token: string, expires: Date, secure: boolean) =>
  HttpEffect.appendPreResponseHandler((_request, response) =>
    Effect.orDie(HttpServerResponse.setCookie(response, name, token, { ...cookieAttributes(secure), expires })),
  );

/** Expires every session cookie name on the response about to be sent, with the attributes they were written with. */
export const clearSessionCookies = (names: ReadonlyArray<string>, secure: boolean) =>
  HttpEffect.appendPreResponseHandler((_request, response) =>
    Effect.orDie(
      Effect.reduce(
        names,
        () => response,
        (current, name) => HttpServerResponse.expireCookie(current, name, cookieAttributes(secure)),
      ),
    ),
  );

/** The domain's principal of an authenticated user: its id and role, never its name (INV-17). */
export const principalOf = (principal: AuthPrincipal): Principal => ({
  userId: UserId.make(principal.userId),
  role: principal.role,
});

/** Whether `role` may call an endpoint whose `Roles` annotation is `roles`; none named refuses every role. */
export const roleAllowed = (roles: ReadonlyArray<Role> | undefined, role: Role): boolean =>
  roles?.includes(role) === true;

/** The middleware over `@kernel/auth` and the cookie settings. */
export const SessionLive: Layer.Layer<Session, never, AuthService | AuthConfig> = Layer.effect(
  Session,
  Effect.gen(function* () {
    const auth = yield* AuthService;
    const config = yield* AuthConfig;
    const names = sessionCookieNames(config.cookieSecure);
    const writeName = names[0] ?? "session";

    return Session.of((httpEffect, { endpoint }) =>
      Effect.gen(function* () {
        const token = tokenIn(yield* cookieHeader, names);
        if (Option.isNone(token)) return yield* new NoSession();
        const authenticated = yield* auth
          .authenticate(token.value)
          .pipe(Effect.catchTag("SessionRefused", () => Effect.fail(new NoSession())));
        const principal = principalOf(authenticated.principal);
        if (!roleAllowed(Context.getOrUndefined(endpoint.annotations, Roles), principal.role)) {
          return yield* new RoleRefused();
        }
        if (Option.isSome(authenticated.refreshedTo)) {
          yield* writeSessionCookie(writeName, token.value, authenticated.refreshedTo.value, config.cookieSecure);
        }
        return yield* Effect.provideService(httpEffect, CurrentPrincipal, principal);
      }),
    );
  }),
);
