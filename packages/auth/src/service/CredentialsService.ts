import { Context, Effect, Layer, Option } from "effect";
import { SignInRefused } from "../errors.js";
import { DEFAULT_PASSWORD_POLICY } from "../policy/password.js";
import { PasswordHasher } from "../primitives/PasswordHasher.js";
import type { Principal } from "../Role.js";
import { UsersRepo } from "../repo/UsersRepo.js";
import { type SessionInfo, SessionManager } from "./SessionManager.js";
import { UserSeeder, type UserSeederShape } from "./UserSeeder.js";

export interface SignedIn {
  /** The signed token `v1.<random>.<hmac>`. Only its digest is stored. */
  readonly token: string;
  readonly session: SessionInfo;
  readonly principal: Principal;
}

/** The fixed life of a session an invite link gives: 12 hours, never refreshed past (story 105, AD-25 rule 6). */
export const INVITE_SESSION_SECONDS = 12 * 60 * 60;

export interface CredentialsServiceShape {
  readonly signIn: (input: {
    readonly name: string;
    readonly password: string;
  }) => Effect.Effect<SignedIn, SignInRefused>;
  /**
   * A session of `INVITE_SESSION_SECONDS` for the user an invite token names, after its MAC was verified (story 105).
   * The name matches without regard to case, as sign-in's does. An unknown name is `SignInRefused`. No password.
   */
  readonly signInByInvite: (name: string) => Effect.Effect<SignedIn, SignInRefused>;
  /** Delegates to `UserSeeder` (story 73). */
  readonly seedUser: UserSeederShape["seedUser"];
}

const makeCredentialsService = Effect.gen(function* () {
  const users = yield* UsersRepo;
  const hasher = yield* PasswordHasher;
  const sessions = yield* SessionManager;
  const seeder = yield* UserSeeder;

  /**
   * Every path runs one hash verify. Without the dummy verify an unknown name would answer at once and a wrong
   * password after a full argon2id verify, which tells which names exist.
   */
  const signIn = Effect.fnUntraced(function* (input: { readonly name: string; readonly password: string }) {
    // A password over the policy's cap is refused before any argon2 work, whatever the name.
    if (input.password.length > DEFAULT_PASSWORD_POLICY.maxLength) return yield* new SignInRefused();
    const found = yield* users.findByName(input.name);
    if (Option.isNone(found)) {
      yield* hasher.dummyVerify;
      return yield* new SignInRefused();
    }
    const { user, passwordHash } = found.value;

    const result = yield* hasher.verify(input.password, passwordHash);
    if (!result.valid) return yield* new SignInRefused();

    // The argon2 parameters changed since this hash was written: hash again with the current ones.
    if (result.needsRehash) {
      yield* users.updatePasswordHash(user.id, yield* hasher.hash(input.password));
    }

    const issued = yield* sessions.create(user.id);
    return {
      token: issued.token,
      session: issued.session,
      principal: { userId: user.id, name: user.name, role: user.role },
    } satisfies SignedIn;
  });

  const signInByInvite = Effect.fnUntraced(function* (name: string) {
    const found = yield* users.findByName(name);
    if (Option.isNone(found)) return yield* new SignInRefused();
    const { user } = found.value;
    const issued = yield* sessions.createFixed(user.id, INVITE_SESSION_SECONDS);
    return {
      token: issued.token,
      session: issued.session,
      principal: { userId: user.id, name: user.name, role: user.role },
    } satisfies SignedIn;
  });

  return { signIn, signInByInvite, seedUser: seeder.seedUser } satisfies CredentialsServiceShape;
});

/** Checks passwords and seeds users. **Requires:** `UsersRepo`, `PasswordHasher`, `SessionManager`,
 * `UserSeeder`. */
export class CredentialsService extends Context.Service<CredentialsService, CredentialsServiceShape>()(
  "auth/CredentialsService",
  { make: makeCredentialsService },
) {
  static layer = Layer.effect(CredentialsService, makeCredentialsService);
}
