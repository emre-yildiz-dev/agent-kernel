import { assert, layer } from "@effect/vitest";
import { AuthLive } from "@kernel/auth/AuthLive";
import { AuthService } from "@kernel/auth/AuthService";
import { AuthStoreFailed, SessionRefused, SignInRefused } from "@kernel/auth/errors";
import { SessionsRepo } from "@kernel/auth/repo/SessionsRepo";
import { UsersRepo } from "@kernel/auth/repo/UsersRepo";
import { AuthConfig } from "@kernel/config/AuthConfig";
import type { Db } from "@kernel/db/Db";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { Cause, Effect, Exit, Layer, Option } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { testAuthConfig } from "./helpers.js";

/**
 * REQ-121 and REQ-122 against a fresh, migrated database, with a low argon2 cost. Without the test services: the
 * SQL expiry filter compares with PostgreSQL's `now()`, so the sessions must be written with the real time.
 */

/**
 * Compile time: `AuthLive` is exactly `Layer<AuthService, never, Db | AuthConfig>`. An annotation alone would accept a
 * layer that also published its repositories, because a layer's output is contravariant. Exported only so it is used.
 */
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends <T>() => T extends Y ? 1 : 2 ? true : false;
export const authLiveIsExactlyClosed: Equal<typeof AuthLive, Layer.Layer<AuthService, never, Db | AuthConfig>> = true;

const PASSWORD = "operator one password";

const TestLayer = Layer.mergeAll(AuthLive, SessionsRepo.layer, UsersRepo.layer).pipe(
  Layer.provideMerge(freshDatabaseLayer("auth_live")),
  Layer.provide(Layer.succeed(AuthConfig, testAuthConfig())),
);

/** The tag of the failure or defect an effect ends with, or "ok". */
const endOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.exit(effect).pipe(
    Effect.map((exit) => {
      if (Exit.isSuccess(exit)) return "ok";
      const squashed = Cause.squash(exit.cause) as { _tag?: unknown };
      return typeof squashed._tag === "string" ? squashed._tag : "untagged";
    }),
  );

const seedOperator = (name: string) =>
  Effect.gen(function* () {
    const auth = yield* AuthService;
    const seeded = yield* auth.seedUser({ name, role: "operator", password: PASSWORD });
    return Option.getOrThrow(seeded);
  });

layer(TestLayer, { timeout: 60_000, excludeTestServices: true })("AuthLive", (it) => {
  it.effect("a seeded operator signs in with its password and gets an operator session", () =>
    Effect.gen(function* () {
      const auth = yield* AuthService;
      const seeded = yield* seedOperator("operator-1");
      const signedIn = yield* auth.signIn({ name: "operator-1", password: PASSWORD });
      assert.deepStrictEqual(signedIn.principal, { userId: seeded.userId, name: "operator-1", role: "operator" });
      assert.match(signedIn.token, /^v1\./);
      assert.isTrue(signedIn.session.expiresAt.getTime() > Date.now());

      const authenticated = yield* auth.authenticate(signedIn.token);
      assert.deepStrictEqual(authenticated.principal, signedIn.principal);
      assert.strictEqual(authenticated.session.id, signedIn.session.id);
    }),
  );

  it.effect("the name matches without regard to case", () =>
    Effect.gen(function* () {
      const auth = yield* AuthService;
      yield* seedOperator("operator-2");
      const signedIn = yield* auth.signIn({ name: "OPERATOR-2", password: PASSWORD });
      assert.strictEqual(signedIn.principal.name, "operator-2");
      assert.strictEqual(signedIn.principal.role, "operator");
    }),
  );

  it.effect("a wrong password and an unknown name are both refused with SignInRefused", () =>
    Effect.gen(function* () {
      const auth = yield* AuthService;
      yield* seedOperator("operator-3");
      const wrong = yield* Effect.flip(auth.signIn({ name: "operator-3", password: "not the password at all" }));
      assert.instanceOf(wrong, SignInRefused);
      const unknown = yield* Effect.flip(auth.signIn({ name: "nobody-here", password: PASSWORD }));
      assert.instanceOf(unknown, SignInRefused);
    }),
  );

  it.effect("a token with one changed byte is refused with SessionRefused", () =>
    Effect.gen(function* () {
      const auth = yield* AuthService;
      yield* seedOperator("operator-4");
      const { token } = yield* auth.signIn({ name: "operator-4", password: PASSWORD });
      const at = token.length - 2;
      const forged = `${token.slice(0, at)}${token[at] === "A" ? "B" : "A"}${token.slice(at + 1)}`;
      assert.instanceOf(yield* Effect.flip(auth.authenticate(forged)), SessionRefused);
      assert.strictEqual((yield* auth.authenticate(token)).principal.name, "operator-4");
    }),
  );

  it.effect("a session whose expires_at is in the past is refused by the SQL filter", () =>
    Effect.gen(function* () {
      const auth = yield* AuthService;
      const sql = yield* SqlClient;
      yield* seedOperator("operator-5");
      const { token, session } = yield* auth.signIn({ name: "operator-5", password: PASSWORD });
      yield* sql`UPDATE auth.sessions SET expires_at = now() - interval '1 second' WHERE id = ${session.id}`;
      assert.instanceOf(yield* Effect.flip(auth.authenticate(token)), SessionRefused);
    }),
  );

  it.effect("a session past its absolute life (expired in SQL) is refused and its row deleted", () =>
    Effect.gen(function* () {
      const auth = yield* AuthService;
      const sql = yield* SqlClient;
      yield* seedOperator("operator-6");
      const { token, session } = yield* auth.signIn({ name: "operator-6", password: PASSWORD });
      yield* sql`UPDATE auth.sessions SET created_at = now() - interval '31 days', expires_at = now() - interval '1 day' WHERE id = ${session.id}`;
      assert.instanceOf(yield* Effect.flip(auth.authenticate(token)), SessionRefused);
      const rows = yield* sql`SELECT id FROM auth.sessions WHERE id = ${session.id}`;
      assert.strictEqual(rows.length, 0);
    }),
  );

  it.effect("a token is refused after signOut", () =>
    Effect.gen(function* () {
      const auth = yield* AuthService;
      yield* seedOperator("operator-7");
      const { token, session } = yield* auth.signIn({ name: "operator-7", password: PASSWORD });
      assert.isTrue(yield* auth.signOut(session.id));
      assert.instanceOf(yield* Effect.flip(auth.authenticate(token)), SessionRefused);
    }),
  );

  it.effect("each of the three roles comes back from the session as seeded", () =>
    Effect.gen(function* () {
      const auth = yield* AuthService;
      for (const role of ["employee", "finance", "operator"] as const) {
        const name = `${role}-roles`;
        yield* auth.seedUser({ name, role, password: PASSWORD });
        const { token } = yield* auth.signIn({ name, password: PASSWORD });
        assert.strictEqual((yield* auth.authenticate(token)).principal.role, role);
      }
    }),
  );

  it.effect("seedUser returns none for a name taken in another case", () =>
    Effect.gen(function* () {
      const auth = yield* AuthService;
      yield* seedOperator("operator-8");
      const again = yield* auth.seedUser({ name: "Operator-8", role: "employee", password: PASSWORD });
      assert.isTrue(Option.isNone(again));
    }),
  );

  it.effect("only a hash of the password and of the token is stored", () =>
    Effect.gen(function* () {
      const auth = yield* AuthService;
      const sql = yield* SqlClient;
      const seeded = yield* seedOperator("operator-9");
      const { token, session } = yield* auth.signIn({ name: "operator-9", password: PASSWORD });
      const [user] = yield* sql<{
        password_hash: string;
      }>`SELECT password_hash FROM auth.users WHERE id = ${seeded.userId}`;
      assert.match(user.password_hash, /^\$argon2id\$/);
      const [row] = yield* sql<{ token_hash: string }>`SELECT token_hash FROM auth.sessions WHERE id = ${session.id}`;
      assert.match(row.token_hash, /^[0-9a-f]{64}$/);
      assert.notInclude(token, row.token_hash);
    }),
  );

  it.effect("a database failure dies as a field-free AuthStoreFailed", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionsRepo;
      const exit = yield* Effect.exit(
        sessions.insert({
          userId: "00000000-0000-7000-8000-000000000000",
          tokenHash: "f".repeat(64),
          expiresAt: new Date(Date.now() + 60_000),
          createdAt: new Date(),
        }),
      );
      assert.isTrue(Exit.isFailure(exit));
      if (Exit.isFailure(exit)) {
        const defect = Cause.squash(exit.cause);
        assert.instanceOf(defect, AuthStoreFailed);
        assert.deepStrictEqual(Object.keys(defect as object), ["_tag"]);
        assert.isUndefined((defect as Error).cause);
        assert.notInclude(Cause.pretty(exit.cause), "f".repeat(64));
      }
    }),
  );

  // Last: it drops the role CHECK of this file's own database to plant a role outside the three.
  it.effect("a stored role outside the three dies as AuthStoreFailed", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const users = yield* UsersRepo;
      const seeded = yield* seedOperator("operator-10");
      yield* sql`ALTER TABLE auth.users DROP CONSTRAINT users_role`;
      yield* sql`UPDATE auth.users SET role = 'admin' WHERE id = ${seeded.userId}`;
      assert.strictEqual(yield* endOf(users.findById(seeded.userId)), "AuthStoreFailed");
      assert.strictEqual(yield* endOf(users.findByName("operator-10")), "AuthStoreFailed");
    }),
  );
});
