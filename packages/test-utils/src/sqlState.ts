import { Cause, Effect, Exit } from "effect";

const sqlStatePattern = /^[0-9A-Z]{5}$/;

/**
 * The PostgreSQL SQLSTATE an error carries, searching its `reason` and `cause` chain. `SqlError` keeps the server's
 * fields on `reason.cause`; Drizzle's query error holds the `SqlError` in a `Cause` on its `cause`. `undefined` when
 * none is found.
 */
export const sqlStateOf = (error: unknown): string | undefined => {
  const seen = new Set<unknown>();
  let queue: Array<unknown> = [error];
  while (queue.length > 0) {
    const next: Array<unknown> = [];
    for (const value of queue) {
      if (typeof value !== "object" || value === null || seen.has(value)) continue;
      seen.add(value);
      if (Cause.isCause(value)) {
        next.push(Cause.squash(value));
        continue;
      }
      const record = value as { code?: unknown; reason?: unknown; cause?: unknown };
      if (typeof record.code === "string" && sqlStatePattern.test(record.code)) return record.code;
      next.push(record.reason, record.cause);
    }
    queue = next;
  }
  return undefined;
};

/** Runs `effect` and returns `"ok"` if it succeeded, else the SQLSTATE of its failure (or `"no-sqlstate"`). */
export const outcomeOf = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<string, never, R> =>
  Effect.map(Effect.exit(effect), (exit) =>
    Exit.isSuccess(exit) ? "ok" : (sqlStateOf(Cause.squash(exit.cause)) ?? "no-sqlstate"),
  );
