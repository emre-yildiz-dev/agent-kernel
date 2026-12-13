import { assert, describe, it } from "@effect/vitest";
import { SessionRefused } from "@kernel/auth/errors";
import { TokenCodec } from "@kernel/auth/primitives/TokenCodec";
import { SessionsRepo } from "@kernel/auth/repo/SessionsRepo";
import { UsersRepo } from "@kernel/auth/repo/UsersRepo";
import { refreshDecision, SessionManager } from "@kernel/auth/service/SessionManager";
import { AuthConfig, type AuthConfigShape } from "@kernel/config/AuthConfig";
import { Effect, Layer, Option } from "effect";
import { TestClock } from "effect/testing";
import { memorySessions, memoryUsers, testAuthConfig } from "./helpers.js";

/**
 * REQ-122 against `TestClock`, with in-memory repositories. The in-memory `findLiveByDigest` does not filter on
 * expiry, so the expiry refusals here are `SessionManager`'s own check against `Clock`.
 */

const OPERATOR = { id: "user-op", name: "operator-1", role: "operator" as const, createdAt: new Date(0) };

/** Windows in seconds small enough to step through: idle 100, absolute 150, update age 10. */
const SHORT = { sessionIdleSeconds: 100, sessionAbsoluteSeconds: 150, sessionUpdateAgeSeconds: 10 };

const harness = (overrides: Partial<AuthConfigShape> = {}) => {
  const sessions = memorySessions();
  const users = memoryUsers([{ user: OPERATOR, passwordHash: "unused" }]);
  const config = Layer.succeed(AuthConfig, testAuthConfig(overrides));
  const layer = SessionManager.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(SessionsRepo, sessions.repo),
        Layer.succeed(UsersRepo, users.repo),
        TokenCodec.layer.pipe(Layer.provide(config)),
        config,
      ),
    ),
  );
  return { sessions, users, layer };
};

const refused = <A>(effect: Effect.Effect<A, SessionRefused>) =>
  Effect.flip(effect).pipe(Effect.map((error) => error instanceof SessionRefused));

describe("SessionManager", () => {
  it.effect("create then validate gives the principal with its role and no refresh", () => {
    const h = harness();
    return Effect.gen(function* () {
      const manager = yield* SessionManager;
      const created = yield* manager.create(OPERATOR.id);
      const result = yield* manager.validate(created.token);
      assert.deepStrictEqual(result.principal, { userId: OPERATOR.id, name: "operator-1", role: "operator" });
      assert.strictEqual(result.session.id, created.session.id);
      assert.isTrue(Option.isNone(result.refreshedTo));
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("stores only the digest, never the token", () => {
    const h = harness();
    return Effect.gen(function* () {
      const manager = yield* SessionManager;
      const created = yield* manager.create(OPERATOR.id);
      const row = h.sessions.rows.get(created.session.id);
      assert.isDefined(row);
      assert.notInclude(created.token, row?.tokenHash ?? "");
      assert.notInclude(row?.tokenHash ?? "", created.token.split(".")[1]);
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("refuses a token with one changed character", () => {
    const h = harness();
    return Effect.gen(function* () {
      const manager = yield* SessionManager;
      const { token } = yield* manager.create(OPERATOR.id);
      const at = token.length - 3;
      const forged = `${token.slice(0, at)}${token[at] === "A" ? "B" : "A"}${token.slice(at + 1)}`;
      assert.isTrue(yield* refused(manager.validate(forged)));
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("refuses a well-signed token that has no session row", () => {
    const h = harness();
    return Effect.gen(function* () {
      const manager = yield* SessionManager;
      const codec = yield* TokenCodec;
      const { token } = yield* codec.generate;
      assert.isTrue(yield* refused(manager.validate(token)));
    }).pipe(
      Effect.provide(
        Layer.merge(h.layer, TokenCodec.layer.pipe(Layer.provide(Layer.succeed(AuthConfig, testAuthConfig())))),
      ),
    );
  });

  it.effect("refuses a session past its idle expiry by Clock alone, and keeps the row", () => {
    const h = harness(SHORT);
    return Effect.gen(function* () {
      const manager = yield* SessionManager;
      const created = yield* manager.create(OPERATOR.id);
      yield* TestClock.adjust("100 seconds");
      assert.isTrue(yield* refused(manager.validate(created.token)));
      assert.isTrue(h.sessions.rows.has(created.session.id));
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("refreshes after the update age and not before", () => {
    const h = harness(SHORT);
    return Effect.gen(function* () {
      const manager = yield* SessionManager;
      const created = yield* manager.create(OPERATOR.id);
      assert.strictEqual(created.session.expiresAt.getTime(), 100_000);

      yield* TestClock.adjust("10 seconds");
      const early = yield* manager.validate(created.token);
      assert.isTrue(Option.isNone(early.refreshedTo));

      yield* TestClock.adjust("1 second");
      const later = yield* manager.validate(created.token);
      assert.strictEqual(Option.getOrThrow(later.refreshedTo).getTime(), 111_000);
      assert.strictEqual(h.sessions.rows.get(created.session.id)?.expiresAt.getTime(), 111_000);
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("caps the refresh at the absolute life, then refuses and deletes the row past it", () => {
    const h = harness(SHORT);
    return Effect.gen(function* () {
      const manager = yield* SessionManager;
      const created = yield* manager.create(OPERATOR.id);

      yield* TestClock.adjust("90 seconds");
      const capped = yield* manager.validate(created.token);
      assert.strictEqual(Option.getOrThrow(capped.refreshedTo).getTime(), 150_000);

      yield* TestClock.adjust("59 seconds");
      const atCap = yield* manager.validate(created.token);
      assert.isTrue(Option.isNone(atCap.refreshedTo));

      yield* TestClock.adjust("1 second");
      assert.isTrue(yield* refused(manager.validate(created.token)));
      assert.isFalse(h.sessions.rows.has(created.session.id));
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("refuses a token after revoke", () => {
    const h = harness();
    return Effect.gen(function* () {
      const manager = yield* SessionManager;
      const created = yield* manager.create(OPERATOR.id);
      assert.isTrue(yield* manager.revoke(created.session.id));
      assert.isTrue(yield* refused(manager.validate(created.token)));
      assert.isFalse(yield* manager.revoke(created.session.id));
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("refuses a session whose user is gone", () => {
    const h = harness();
    return Effect.gen(function* () {
      const manager = yield* SessionManager;
      const created = yield* manager.create(OPERATOR.id);
      h.users.rows.delete(OPERATOR.id);
      assert.isTrue(yield* refused(manager.validate(created.token)));
    }).pipe(Effect.provide(h.layer));
  });
});

describe("refreshDecision", () => {
  const at = (seconds: number) => new Date(seconds * 1000);

  it("keeps a session touched within the update age", () => {
    assert.deepStrictEqual(refreshDecision({ createdAt: at(0), expiresAt: at(100) }, at(10), SHORT), { _tag: "Keep" });
  });

  it("moves the expiry to now + idle past the update age", () => {
    assert.deepStrictEqual(refreshDecision({ createdAt: at(0), expiresAt: at(100) }, at(20), SHORT), {
      _tag: "Refresh",
      expiresAt: at(120),
    });
  });

  it("never moves the expiry past createdAt + absolute", () => {
    assert.deepStrictEqual(refreshDecision({ createdAt: at(0), expiresAt: at(100) }, at(80), SHORT), {
      _tag: "Refresh",
      expiresAt: at(150),
    });
  });

  it("keeps a capped session instead of touching it again", () => {
    assert.deepStrictEqual(refreshDecision({ createdAt: at(0), expiresAt: at(150) }, at(140), SHORT), { _tag: "Keep" });
  });
});
