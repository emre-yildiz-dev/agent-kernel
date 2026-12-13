import { AuthConfig } from "@kernel/config/AuthConfig";
import { Context, Effect, Layer, Option } from "effect";
import { SessionRefused } from "../errors.js";
import { TokenCodec } from "../primitives/TokenCodec.js";
import type { Principal } from "../Role.js";
import { SessionsRepo } from "../repo/SessionsRepo.js";
import { UsersRepo } from "../repo/UsersRepo.js";

/** What a caller may know of a session: its id and when it expires. */
export interface SessionInfo {
  readonly id: string;
  readonly expiresAt: Date;
}

export interface Authenticated {
  readonly principal: Principal;
  readonly session: SessionInfo;
  /** The new expiry when this call moved it. */
  readonly refreshedTo: Option.Option<Date>;
}

export interface SessionWindows {
  readonly sessionIdleSeconds: number;
  readonly sessionAbsoluteSeconds: number;
  readonly sessionUpdateAgeSeconds: number;
}

export type RefreshDecision = { readonly _tag: "Refresh"; readonly expiresAt: Date } | { readonly _tag: "Keep" };

/** What decides where a session ends: when it was created, and the fixed end it was given, if any. */
export interface SessionLife {
  readonly createdAt: Date;
  /** A fixed end set at creation (an invite's session, story 105); NULL or absent for a sign-in's. */
  readonly absoluteExpiresAt?: Date | null;
}

/**
 * The end of a session's life, which no activity moves: the earlier of `createdAt` + the absolute window and the
 * session's own fixed end. A session without a fixed end (NULL) ends as every session did before story 105. The ONE
 * place the end is computed: creation, refresh and validation all read it here.
 */
export const sessionEnd = (session: SessionLife, cfg: SessionWindows): Date => {
  const windowEnd = session.createdAt.getTime() + cfg.sessionAbsoluteSeconds * 1000;
  const fixed = session.absoluteExpiresAt ?? null;
  return new Date(fixed === null ? windowEnd : Math.min(windowEnd, fixed.getTime()));
};

/**
 * The rolling expiry. The table has no column for the last touch, so it is read back as `expiresAt − idle`. Once that
 * is older than `updateAge`, the expiry moves to `now + idle`, capped at the session's end (`sessionEnd`). A move that
 * would not make the expiry later is no move, so a capped session is not touched on every call.
 *
 * Pure, so `TestClock` can drive it.
 */
export const refreshDecision = (
  session: SessionLife & { readonly expiresAt: Date },
  now: Date,
  cfg: SessionWindows,
): RefreshDecision => {
  const lastTouch = session.expiresAt.getTime() - cfg.sessionIdleSeconds * 1000;
  if (now.getTime() - lastTouch <= cfg.sessionUpdateAgeSeconds * 1000) return { _tag: "Keep" };
  const next = Math.min(now.getTime() + cfg.sessionIdleSeconds * 1000, sessionEnd(session, cfg).getTime());
  if (next <= session.expiresAt.getTime()) return { _tag: "Keep" };
  return { _tag: "Refresh", expiresAt: new Date(next) };
};

export interface SessionManagerShape {
  readonly create: (userId: string) => Effect.Effect<{ readonly token: string; readonly session: SessionInfo }>;
  /**
   * A session with a fixed life of `seconds` from now (an invite's, story 105): no refresh moves its end past it, and
   * the absolute window still caps it.
   */
  readonly createFixed: (
    userId: string,
    seconds: number,
  ) => Effect.Effect<{ readonly token: string; readonly session: SessionInfo }>;
  readonly validate: (token: string) => Effect.Effect<Authenticated, SessionRefused>;
  /** True when a session was deleted. */
  readonly revoke: (sessionId: string) => Effect.Effect<boolean>;
}

const currentDate = Effect.clockWith((clock) => clock.currentTimeMillis).pipe(Effect.map((ms) => new Date(ms)));

const makeSessionManager = Effect.gen(function* () {
  const cfg = yield* AuthConfig;
  const codec = yield* TokenCodec;
  const sessions = yield* SessionsRepo;
  const users = yield* UsersRepo;

  // `createdAt` is written from the same Clock that later measures the end. A fixed end is a column of its own, so
  // `createdAt` stays the real time of creation.
  const insertSession = Effect.fnUntraced(function* (userId: string, fixedSeconds: number | null) {
    const issued = yield* codec.generate;
    const now = yield* currentDate;
    const absoluteExpiresAt = fixedSeconds === null ? null : new Date(now.getTime() + fixedSeconds * 1000);
    const end = sessionEnd({ createdAt: now, absoluteExpiresAt }, cfg);
    const expiresAt = new Date(Math.min(now.getTime() + cfg.sessionIdleSeconds * 1000, end.getTime()));
    const row = yield* sessions.insert({
      userId,
      tokenHash: issued.digest,
      expiresAt,
      createdAt: now,
      absoluteExpiresAt,
    });
    return { token: issued.token, session: { id: row.id, expiresAt: row.expiresAt } };
  });

  const create = (userId: string) => insertSession(userId, null);
  const createFixed = (userId: string, seconds: number) => insertSession(userId, seconds);

  const validate = Effect.fnUntraced(function* (token: string) {
    const parsed = codec.parse(token);
    if (Option.isNone(parsed)) return yield* new SessionRefused();

    const found = yield* sessions.findLiveByDigest(parsed.value.digest);
    if (Option.isNone(found)) {
      // The expiry is capped at the session's end, so a session past it is filtered out here: delete its row.
      yield* sessions.deleteExpiredByDigest(parsed.value.digest);
      return yield* new SessionRefused();
    }
    const session = found.value;

    const now = yield* currentDate;
    if (now.getTime() >= sessionEnd(session, cfg).getTime()) {
      yield* sessions.deleteById(session.id);
      return yield* new SessionRefused();
    }
    // SQL already filtered on now(); this repeats it against Clock, so the two cannot disagree in our favour.
    if (now.getTime() >= session.expiresAt.getTime()) return yield* new SessionRefused();

    const user = yield* users.findById(session.userId);
    // The foreign key cascades, so this is unreachable; refuse if it is reached.
    if (Option.isNone(user)) return yield* new SessionRefused();

    const principal: Principal = { userId: user.value.id, name: user.value.name, role: user.value.role };
    const decision = refreshDecision(session, now, cfg);
    if (decision._tag === "Refresh") {
      yield* sessions.touch(session.id, decision.expiresAt);
      return {
        principal,
        session: { id: session.id, expiresAt: decision.expiresAt },
        refreshedTo: Option.some(decision.expiresAt),
      } satisfies Authenticated;
    }
    return {
      principal,
      session: { id: session.id, expiresAt: session.expiresAt },
      refreshedTo: Option.none<Date>(),
    } satisfies Authenticated;
  });

  return { create, createFixed, validate, revoke: sessions.deleteById } satisfies SessionManagerShape;
});

/** Issues, checks and ends sessions. **Requires:** `AuthConfig`, `TokenCodec`, `SessionsRepo`, `UsersRepo`. */
export class SessionManager extends Context.Service<SessionManager, SessionManagerShape>()("auth/SessionManager", {
  make: makeSessionManager,
}) {
  static layer = Layer.effect(SessionManager, makeSessionManager);
}
