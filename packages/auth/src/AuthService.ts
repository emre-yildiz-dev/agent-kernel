import { Context, Effect, Layer } from "effect";
import { CredentialsService, type CredentialsServiceShape } from "./service/CredentialsService.js";
import { SessionManager, type SessionManagerShape } from "./service/SessionManager.js";

/**
 * The whole public surface of `@kernel/auth`. Each member is a delegate's own type, so a change to a delegate's
 * signature breaks this file rather than widening the facade.
 */
export interface AuthServiceShape {
  readonly signIn: CredentialsServiceShape["signIn"];
  readonly signInByInvite: CredentialsServiceShape["signInByInvite"];
  readonly authenticate: SessionManagerShape["validate"];
  readonly signOut: SessionManagerShape["revoke"];
  readonly seedUser: CredentialsServiceShape["seedUser"];
}

const makeAuthService = Effect.gen(function* () {
  const credentials = yield* CredentialsService;
  const sessions = yield* SessionManager;
  return {
    signIn: credentials.signIn,
    signInByInvite: credentials.signInByInvite,
    authenticate: sessions.validate,
    signOut: sessions.revoke,
    seedUser: credentials.seedUser,
  } satisfies AuthServiceShape;
});

/** The facade consumers depend on. Build it with `AuthLive`. */
export class AuthService extends Context.Service<AuthService, AuthServiceShape>()("auth/AuthService", {
  make: makeAuthService,
}) {
  static layer = Layer.effect(AuthService, makeAuthService);
}
