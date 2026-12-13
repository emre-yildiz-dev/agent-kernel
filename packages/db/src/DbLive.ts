import { PgClient } from "@effect/sql-pg";
import { DbConfig } from "@kernel/config/DbConfig";
import { Effect, Layer, Redacted } from "effect";
import type { SqlClient } from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

/**
 * Adds `statement_timeout` to a connection URL unless the URL already names one. An explicit value wins. A URL that
 * does not parse is returned unchanged: the driver reports it as the connection error it is.
 */
export const withStatementTimeout = (url: string, millis: number): string => {
  try {
    const parsed = new URL(url);
    if (parsed.searchParams.has("statement_timeout")) return url;
    parsed.searchParams.set("statement_timeout", String(millis));
    return parsed.toString();
  } catch {
    return url;
  }
};

/** Reads `statement_timeout` back out of a URL, or `undefined` when there is none or the URL does not parse. */
export const statementTimeoutOf = (url: string): string | undefined => {
  try {
    return new URL(url).searchParams.get("statement_timeout") ?? undefined;
  } catch {
    return undefined;
  }
};

/**
 * The PostgreSQL pool, from `DbConfig`.
 *
 * `@effect/sql-pg` parses a fixed set of URL parameters and ignores the rest, so `statement_timeout` in the URL alone
 * never reaches the server. It is read back out and handed to `startupParameters`, which goes into the startup packet
 * of every physical connection of this pool.
 */
export const DbLive: Layer.Layer<PgClient.PgClient | SqlClient, SqlError, DbConfig> = Layer.unwrap(
  Effect.map(DbConfig, (config) => {
    const url = withStatementTimeout(Redacted.value(config.url), config.statementTimeoutMillis);
    const statementTimeout = statementTimeoutOf(url);
    return PgClient.layer({
      url: Redacted.make(url),
      maxConnections: config.poolSize,
      // Spread, not `undefined`: `exactOptionalPropertyTypes` refuses it, and the server would read the string.
      ...(statementTimeout === undefined ? {} : { startupParameters: { statement_timeout: statementTimeout } }),
    });
  }),
);
