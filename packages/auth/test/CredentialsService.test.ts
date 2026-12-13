import { assert, describe, it } from "@effect/vitest";
import { PasswordRefused, SignInRefused } from "@kernel/auth/errors";
import { PasswordHasher, type PasswordHasherShape } from "@kernel/auth/primitives/PasswordHasher";
import { UsersRepo } from "@kernel/auth/repo/UsersRepo";
import { CredentialsService, INVITE_SESSION_SECONDS } from "@kernel/auth/service/CredentialsService";
import { SessionManager, type SessionManagerShape } from "@kernel/auth/service/SessionManager";
import { UserSeeder } from "@kernel/auth/service/UserSeeder";
import { Effect, Layer, Option } from "effect";
import { memoryUsers } from "./helpers.js";

/**
 * `signIn` and `seedUser` with a counting stub hasher. The stub "hashes" by prefixing, so the tests read which path
 * ran: every refusal costs exactly one verify, the unknown name included.
 */

const stubHasher = (needsRehash = false) => {
  const counts = { verify: 0, dummy: 0, hash: 0 };
  const hasher: PasswordHasherShape = {
    hash: (plaintext) =>
      Effect.sync(() => {
        counts.hash++;
        return `hashed:${plaintext}`;
      }),
    verify: (plaintext, stored) =>
      Effect.sync(() => {
        counts.verify++;
        return {
          valid: stored === `hashed:${plaintext}`,
          needsRehash: needsRehash && stored === `hashed:${plaintext}`,
        };
      }),
    dummyVerify: Effect.sync(() => {
      counts.dummy++;
    }),
  };
  return { counts, hasher };
};

/** The fixed lives `createFixed` was asked for, by user id (story 105). */
const fixedLives: Array<{ readonly userId: string; readonly seconds: number }> = [];

const stubSessions: SessionManagerShape = {
  create: () => Effect.succeed({ token: "v1.token.sig", session: { id: "session-1", expiresAt: new Date(1000) } }),
  createFixed: (userId, seconds) =>
    Effect.sync(() => {
      fixedLives.push({ userId, seconds });
      return { token: "v1.fixed.sig", session: { id: "session-fixed", expiresAt: new Date(2000) } };
    }),
  validate: () => Effect.die("unused"),
  revoke: () => Effect.die("unused"),
};

const harness = (needsRehash = false) => {
  const users = memoryUsers();
  const hasher = stubHasher(needsRehash);
  const deps = Layer.mergeAll(Layer.succeed(UsersRepo, users.repo), Layer.succeed(PasswordHasher, hasher.hasher));
  const layer = CredentialsService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(deps, Layer.succeed(SessionManager, stubSessions), UserSeeder.layer.pipe(Layer.provide(deps))),
    ),
  );
  return { users, counts: hasher.counts, layer };
};

const PASSWORD = "correct horse battery";

describe("CredentialsService", () => {
  it.effect("seeds a user and signs it in with its role", () => {
    const h = harness();
    return Effect.gen(function* () {
      const credentials = yield* CredentialsService;
      const seeded = yield* credentials.seedUser({ name: "operator-1", role: "operator", password: PASSWORD });
      assert.strictEqual(Option.getOrThrow(seeded).role, "operator");
      const signedIn = yield* credentials.signIn({ name: "operator-1", password: PASSWORD });
      assert.strictEqual(signedIn.principal.role, "operator");
      assert.strictEqual(signedIn.token, "v1.token.sig");
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("refuses an unknown name only after a dummy verify", () => {
    const h = harness();
    return Effect.gen(function* () {
      const credentials = yield* CredentialsService;
      const error = yield* Effect.flip(credentials.signIn({ name: "nobody", password: PASSWORD }));
      assert.instanceOf(error, SignInRefused);
      assert.deepStrictEqual(h.counts, { verify: 0, dummy: 1, hash: 0 });
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("refuses a wrong password after one verify", () => {
    const h = harness();
    return Effect.gen(function* () {
      const credentials = yield* CredentialsService;
      yield* credentials.seedUser({ name: "finance-1", role: "finance", password: PASSWORD });
      const error = yield* Effect.flip(credentials.signIn({ name: "finance-1", password: "another password" }));
      assert.instanceOf(error, SignInRefused);
      assert.strictEqual(h.counts.verify, 1);
      assert.strictEqual(h.counts.dummy, 0);
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("refuses a password over the policy's cap before any verify", () => {
    const h = harness();
    return Effect.gen(function* () {
      const credentials = yield* CredentialsService;
      yield* credentials.seedUser({ name: "operator-9", role: "operator", password: PASSWORD });
      const error = yield* Effect.flip(credentials.signIn({ name: "operator-9", password: "a".repeat(1025) }));
      assert.instanceOf(error, SignInRefused);
      assert.deepStrictEqual({ verify: h.counts.verify, dummy: h.counts.dummy }, { verify: 0, dummy: 0 });
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("refuses a seeded password outside the policy before hashing it", () => {
    const h = harness();
    return Effect.gen(function* () {
      const credentials = yield* CredentialsService;
      const error = yield* Effect.flip(
        credentials.seedUser({ name: "employee-1", role: "employee", password: "short" }),
      );
      assert.instanceOf(error, PasswordRefused);
      assert.strictEqual(h.counts.hash, 0);
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("returns none for a name already taken in another case", () => {
    const h = harness();
    return Effect.gen(function* () {
      const credentials = yield* CredentialsService;
      yield* credentials.seedUser({ name: "employee-1", role: "employee", password: PASSWORD });
      const again = yield* credentials.seedUser({ name: "EMPLOYEE-1", role: "operator", password: PASSWORD });
      assert.isTrue(Option.isNone(again));
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("hashes the password again and stores it when the stored parameters are below the current ones", () => {
    const h = harness(true);
    const updated: Array<string> = [];
    const update = h.users.repo.updatePasswordHash;
    (h.users.repo as { updatePasswordHash: typeof update }).updatePasswordHash = (id, hash) => {
      updated.push(id);
      return update(id, hash);
    };
    return Effect.gen(function* () {
      const credentials = yield* CredentialsService;
      const seeded = yield* credentials.seedUser({ name: "finance-2", role: "finance", password: PASSWORD });
      yield* credentials.signIn({ name: "finance-2", password: PASSWORD });
      assert.deepStrictEqual(updated, [Option.getOrThrow(seeded).userId]);
      assert.strictEqual(h.counts.hash, 2);
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("story 105: signInByInvite gives the stored user a 12-hour fixed session, with no password work", () => {
    const h = harness();
    return Effect.gen(function* () {
      const credentials = yield* CredentialsService;
      const seeded = Option.getOrThrow(
        yield* credentials.seedUser({ name: "operator-9", role: "operator", password: PASSWORD }),
      );
      fixedLives.length = 0;
      const signedIn = yield* credentials.signInByInvite("OPERATOR-9");
      assert.deepStrictEqual(signedIn.principal, { userId: seeded.userId, name: "operator-9", role: "operator" });
      assert.strictEqual(signedIn.session.id, "session-fixed");
      assert.deepStrictEqual(fixedLives, [{ userId: seeded.userId, seconds: 12 * 60 * 60 }]);
      assert.strictEqual(INVITE_SESSION_SECONDS, 43_200);
      assert.deepStrictEqual([h.counts.verify, h.counts.dummy], [0, 0]);

      const unknown = yield* Effect.flip(credentials.signInByInvite("nobody-here"));
      assert.isTrue(unknown instanceof SignInRefused);
      assert.strictEqual(fixedLives.length, 1);
    }).pipe(Effect.provide(h.layer));
  });
});
