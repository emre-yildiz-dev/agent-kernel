import { Db } from "@kernel/db/Db";
import { authSessions } from "@kernel/db/schema/auth";
import { and, eq, gt, lte, sql } from "drizzle-orm";
import { Context, Effect, Layer, Option } from "effect";
import { narrowStore } from "./store.js";

/** A session row. Rows are keyed by `sha256(token)`: this repository never sees a token. */
export interface SessionRow {
  readonly id: string;
  readonly userId: string;
  readonly tokenHash: string;
  readonly expiresAt: Date;
  readonly createdAt: Date;
  /** A fixed end set at creation (an invite's session); NULL or absent for a sign-in's (story 105). */
  readonly absoluteExpiresAt?: Date | null;
}

export interface SessionsRepoShape {
  readonly insert: (input: {
    readonly userId: string;
    readonly tokenHash: string;
    readonly expiresAt: Date;
    readonly createdAt: Date;
    readonly absoluteExpiresAt?: Date | null;
  }) => Effect.Effect<SessionRow>;
  /** The session with this digest whose `expires_at` is after the database's `now()`. */
  readonly findLiveByDigest: (digest: string) => Effect.Effect<Option.Option<SessionRow>>;
  readonly touch: (id: string, expiresAt: Date) => Effect.Effect<void>;
  /** Deletes the session with this digest if its `expires_at` is not after `now()`. True when a row was deleted. */
  readonly deleteExpiredByDigest: (digest: string) => Effect.Effect<boolean>;
  /** True when a row was deleted. */
  readonly deleteById: (id: string) => Effect.Effect<boolean>;
  /** The number of rows deleted. */
  readonly deleteAllForUser: (userId: string) => Effect.Effect<number>;
}

const makeSessionsRepo = Effect.gen(function* () {
  const db = yield* Db;

  const insert = (input: {
    readonly userId: string;
    readonly tokenHash: string;
    readonly expiresAt: Date;
    readonly createdAt: Date;
    readonly absoluteExpiresAt?: Date | null;
  }) =>
    narrowStore(
      db
        .insert(authSessions)
        .values({ id: Bun.randomUUIDv7(), ...input })
        .returning(),
    ).pipe(Effect.map((rows) => (rows satisfies ReadonlyArray<SessionRow>)[0]));

  /**
   * Hard expiry is filtered against PostgreSQL's `now()`, so the database clock is its authority. Rolling refresh and
   * the absolute life are computed in `SessionManager` against Effect's `Clock`, where `TestClock` can move them.
   */
  const findLiveByDigest = (digest: string) =>
    narrowStore(
      db
        .select()
        .from(authSessions)
        .where(and(eq(authSessions.tokenHash, digest), gt(authSessions.expiresAt, sql`now()`))),
    ).pipe(
      Effect.map((rows) =>
        rows.length > 0 ? Option.some((rows satisfies ReadonlyArray<SessionRow>)[0]) : Option.none<SessionRow>(),
      ),
    );

  const touch = (id: string, expiresAt: Date) =>
    narrowStore(db.update(authSessions).set({ expiresAt }).where(eq(authSessions.id, id))).pipe(Effect.asVoid);

  const deleteExpiredByDigest = (digest: string) =>
    narrowStore(
      db
        .delete(authSessions)
        .where(and(eq(authSessions.tokenHash, digest), lte(authSessions.expiresAt, sql`now()`)))
        .returning({ id: authSessions.id }),
    ).pipe(Effect.map((rows) => rows.length > 0));

  const deleteById = (id: string) =>
    narrowStore(db.delete(authSessions).where(eq(authSessions.id, id)).returning({ id: authSessions.id })).pipe(
      Effect.map((rows) => rows.length > 0),
    );

  const deleteAllForUser = (userId: string) =>
    narrowStore(db.delete(authSessions).where(eq(authSessions.userId, userId)).returning({ id: authSessions.id })).pipe(
      Effect.map((rows) => rows.length),
    );

  return {
    insert,
    findLiveByDigest,
    touch,
    deleteExpiredByDigest,
    deleteById,
    deleteAllForUser,
  } satisfies SessionsRepoShape;
});

/** Row access to `auth.sessions`. **Requires:** `Db`. */
export class SessionsRepo extends Context.Service<SessionsRepo, SessionsRepoShape>()("auth/SessionsRepo", {
  make: makeSessionsRepo,
}) {
  static layer = Layer.effect(SessionsRepo, makeSessionsRepo);
}
