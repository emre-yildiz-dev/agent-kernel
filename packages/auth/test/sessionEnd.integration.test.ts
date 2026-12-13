/**
 * The fixed end of a session (story 105, REQ-621; architect's condition 1) against PostgreSQL: the nullable column
 * `auth.sessions.absolute_expires_at`, read through the one `sessionEnd`. An invite's session is never refreshed past
 * its end and is refused after it; a session with NULL there (a sign-in's) behaves as before the column existed.
 *
 * The real clock (`excludeTestServices`): time is moved by shifting a row's times back in SQL.
 */
import { assert, layer } from "@effect/vitest";
import { AuthLive } from "@kernel/auth/AuthLive";
import { AuthService } from "@kernel/auth/AuthService";
import { SessionRefused } from "@kernel/auth/errors";
import { INVITE_SESSION_SECONDS } from "@kernel/auth/service/CredentialsService";
import { AuthConfig } from "@kernel/config/AuthConfig";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { testAuthConfig } from "./helpers.js";

const PASSWORD = "operator one password";

const TestLayer = AuthLive.pipe(
  Layer.provideMerge(freshDatabaseLayer("auth_session_end")),
  Layer.provide(Layer.succeed(AuthConfig, testAuthConfig())),
);

interface Times {
  readonly created_at: Date;
  readonly expires_at: Date;
  readonly absolute_expires_at: Date | null;
}

const timesOf = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const rows =
      yield* sql<Times>`SELECT created_at, expires_at, absolute_expires_at FROM auth.sessions WHERE id = ${id}`;
    return rows[0];
  });

const seed = (name: string) =>
  Effect.gen(function* () {
    const auth = yield* AuthService;
    yield* auth.seedUser({ name, role: "operator", password: PASSWORD });
  });

layer(TestLayer, { timeout: 60_000, excludeTestServices: true })("the session's end column", (it) => {
  it.effect(
    "an invite's session: the column is created_at + 12 h, created_at the real time, never moved by a refresh",
    () =>
      Effect.gen(function* () {
        const auth = yield* AuthService;
        const sql = yield* SqlClient;
        yield* seed("invited-1");
        const before = Date.now();
        const signedIn = yield* auth.signInByInvite("invited-1");
        const created = yield* timesOf(signedIn.session.id);
        assert.isDefined(created);
        if (created === undefined) return;
        assert.isTrue(
          created.created_at.getTime() >= before - 1000 && created.created_at.getTime() <= Date.now() + 1000,
        );
        assert.strictEqual(
          created.absolute_expires_at?.getTime(),
          created.created_at.getTime() + INVITE_SESSION_SECONDS * 1000,
        );
        assert.strictEqual(created.expires_at.getTime(), created.absolute_expires_at?.getTime());

        // Eleven hours later: past the update age, so a refresh is due, but it cannot move the end.
        yield* sql`UPDATE auth.sessions SET created_at = created_at - interval '11 hours', expires_at = expires_at - interval '11 hours', absolute_expires_at = absolute_expires_at - interval '11 hours' WHERE id = ${signedIn.session.id}`;
        const shifted = yield* timesOf(signedIn.session.id);
        const authenticated = yield* auth.authenticate(signedIn.token);
        assert.isTrue(Option.isNone(authenticated.refreshedTo));
        assert.strictEqual(authenticated.session.expiresAt.getTime(), shifted?.expires_at.getTime());
        assert.strictEqual((yield* timesOf(signedIn.session.id))?.expires_at.getTime(), shifted?.expires_at.getTime());
      }),
  );

  it.effect("an invite's session past its end is refused and its row deleted, though expires_at is still ahead", () =>
    Effect.gen(function* () {
      const auth = yield* AuthService;
      const sql = yield* SqlClient;
      yield* seed("invited-2");
      const signedIn = yield* auth.signInByInvite("invited-2");
      // Control: valid now.
      assert.strictEqual((yield* auth.authenticate(signedIn.token)).principal.name, "invited-2");
      yield* sql`UPDATE auth.sessions SET absolute_expires_at = now() - interval '1 second', expires_at = now() + interval '1 day' WHERE id = ${signedIn.session.id}`;
      assert.instanceOf(yield* Effect.flip(auth.authenticate(signedIn.token)), SessionRefused);
      assert.isUndefined(yield* timesOf(signedIn.session.id));
    }),
  );

  it.effect("NULL: a sign-in's session has no fixed end, is refreshed as before, and the 30-day cap still holds", () =>
    Effect.gen(function* () {
      const auth = yield* AuthService;
      const sql = yield* SqlClient;
      yield* seed("signed-in-1");
      const signedIn = yield* auth.signIn({ name: "signed-in-1", password: PASSWORD });
      assert.strictEqual((yield* timesOf(signedIn.session.id))?.absolute_expires_at, null);

      // Two days later: the idle window moves to now + 7 days.
      yield* sql`UPDATE auth.sessions SET created_at = created_at - interval '2 days', expires_at = expires_at - interval '2 days' WHERE id = ${signedIn.session.id}`;
      const before = Date.now();
      const refreshed = yield* auth.authenticate(signedIn.token);
      const to = Option.getOrUndefined(refreshed.refreshedTo)?.getTime() ?? 0;
      assert.isTrue(to >= before + 604800 * 1000 - 1000 && to <= Date.now() + 604800 * 1000 + 1000);

      // Thirty-one days old with expires_at still ahead: the window's cap refuses it, as before.
      yield* sql`UPDATE auth.sessions SET created_at = now() - interval '31 days', expires_at = now() + interval '1 day' WHERE id = ${signedIn.session.id}`;
      assert.instanceOf(yield* Effect.flip(auth.authenticate(signedIn.token)), SessionRefused);
      assert.isUndefined(yield* timesOf(signedIn.session.id));
    }),
  );
});
