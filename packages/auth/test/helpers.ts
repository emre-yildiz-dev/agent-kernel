import type { SessionRow, SessionsRepoShape } from "@kernel/auth/repo/SessionsRepo";
import type { UserCredential, UserRow, UsersRepoShape } from "@kernel/auth/repo/UsersRepo";
import type { AuthConfigShape } from "@kernel/config/AuthConfig";
import { Effect, Option, Redacted } from "effect";

/**
 * A hand-built `AuthConfig`, so every window is fixed here and a changed default cannot move an assertion. The argon2
 * costs are low so tests hash quickly.
 */
export const testAuthConfig = (overrides: Partial<AuthConfigShape> = {}): AuthConfigShape => ({
  secret: Redacted.make("s".repeat(32)),
  sessionIdleSeconds: 604800,
  sessionAbsoluteSeconds: 2592000,
  sessionUpdateAgeSeconds: 86400,
  sessionFreshAgeSeconds: 900,
  argon2MemoryCost: 8192,
  argon2TimeCost: 1,
  argon2Parallelism: 1,
  hashConcurrency: 4,
  cookieSecure: false,
  ...overrides,
});

/**
 * `auth.sessions` in memory. `findLiveByDigest` does not filter on expiry, as PostgreSQL's `now()` would: the unit
 * tests use it to show that `SessionManager` refuses an expired session against `Clock` on its own.
 */
export const memorySessions = () => {
  const rows = new Map<string, SessionRow>();
  let next = 0;
  const repo: SessionsRepoShape = {
    insert: (input) =>
      Effect.sync(() => {
        const row: SessionRow = { id: `session-${++next}`, ...input };
        rows.set(row.id, row);
        return row;
      }),
    findLiveByDigest: (digest) =>
      Effect.sync(() => Option.fromNullishOr([...rows.values()].find((row) => row.tokenHash === digest))),
    touch: (id, expiresAt) =>
      Effect.sync(() => {
        const row = rows.get(id);
        if (row !== undefined) rows.set(id, { ...row, expiresAt });
      }),
    deleteExpiredByDigest: (digest) =>
      Effect.clockWith((clock) => clock.currentTimeMillis).pipe(
        Effect.map((now) => {
          const row = [...rows.values()].find((r) => r.tokenHash === digest && r.expiresAt.getTime() <= now);
          return row !== undefined && rows.delete(row.id);
        }),
      ),
    deleteById: (id) => Effect.sync(() => rows.delete(id)),
    deleteAllForUser: (userId) =>
      Effect.sync(() => {
        let count = 0;
        for (const row of [...rows.values()]) {
          if (row.userId === userId) count += rows.delete(row.id) ? 1 : 0;
        }
        return count;
      }),
  };
  return { rows, repo };
};

/** `auth.users` in memory, matching names without regard to case as the unique index does. */
export const memoryUsers = (seed: ReadonlyArray<UserCredential> = []) => {
  const rows = new Map<string, UserCredential>(seed.map((entry) => [entry.user.id, entry]));
  let next = 0;
  const repo: UsersRepoShape = {
    findByName: (name) =>
      Effect.sync(() =>
        Option.fromNullishOr([...rows.values()].find((entry) => entry.user.name.toLowerCase() === name.toLowerCase())),
      ),
    findById: (id) => Effect.sync(() => Option.map(Option.fromNullishOr(rows.get(id)), (entry) => entry.user)),
    insert: (input) =>
      Effect.sync(() => {
        if ([...rows.values()].some((entry) => entry.user.name.toLowerCase() === input.name.toLowerCase())) {
          return Option.none<UserRow>();
        }
        const user: UserRow = { id: `user-${++next}`, name: input.name, role: input.role, createdAt: new Date(0) };
        rows.set(user.id, { user, passwordHash: input.passwordHash });
        return Option.some(user);
      }),
    updatePasswordHash: (id, passwordHash) =>
      Effect.sync(() => {
        const entry = rows.get(id);
        if (entry !== undefined) rows.set(id, { ...entry, passwordHash });
      }),
  };
  return { rows, repo };
};
