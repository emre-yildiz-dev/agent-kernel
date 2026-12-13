import { randomUUID } from "node:crypto";
import { DbConfig } from "@kernel/config/DbConfig";
import { Db } from "@kernel/db/Db";
import { DbLive } from "@kernel/db/DbLive";
import { migrateDatabase } from "@kernel/db/migrate";
import { Effect, Layer, Redacted } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { inject } from "vitest";

declare module "vitest" {
  /** Set by `globalSetup.ts`: the shared compose server's URL. */
  export interface ProvidedContext {
    postgresUrl: string;
  }
}

/** What `dbLayerFor` and `freshDatabaseLayer` provide: `Db`, `PgClient` and `SqlClient`. */
export type DbServices = Db | Layer.Success<typeof DbLive>;

/** A database of its own on the shared server, migrated, and the way to drop it. */
export interface FreshDatabase {
  readonly name: string;
  /** The shared server's URL with the database swapped for this one. */
  readonly url: string;
  /** `DROP DATABASE … WITH (FORCE)`: ends whatever is still connected to it. */
  readonly drop: () => Promise<void>;
}

/** 12 hex characters of a random UUID: no other worktree or test file can produce the same name. */
export const randomHex = (): string => randomUUID().replaceAll("-", "").slice(0, 12);

/**
 * The layers that reach the database at `url` with a pool of `poolSize`.
 *
 * `Layer.fresh`: `DbLive` and `Db.layer` are module constants, and layers are memoized by reference. Without it, a
 * second pool built where one already exists (a role's connection inside a test that has the file's database) would
 * silently be the first pool.
 */
export const dbLayerFor = (url: string, poolSize = 1) =>
  Layer.fresh(
    Db.layer.pipe(
      Layer.provideMerge(DbLive),
      Layer.provide(Layer.succeed(DbConfig, { url: Redacted.make(url), poolSize, statementTimeoutMillis: 60_000 })),
    ),
  );

/** Runs one effect against the database at `url` on a short-lived pool of one connection. */
export const runOn = <A, E>(url: string, effect: Effect.Effect<A, E, DbServices>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(dbLayerFor(url))));

/** One statement against `url`, outside any transaction (`CREATE` and `DROP DATABASE` refuse one). */
export const execOn = (url: string, statement: string): Promise<void> =>
  runOn(
    url,
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      yield* sql.unsafe(statement);
    }),
  );

/** Applies the repository's migrations to the database at `url`, with the Effect migrator. */
export const migrateUrl = (url: string): Promise<void> => runOn(url, migrateDatabase);

/** The shared server's URL, as the integration project's `globalSetup` provided it. */
export const sharedServerUrl = (): string => {
  const url = inject("postgresUrl");
  if (typeof url !== "string" || url === "") {
    throw new Error("freshDatabase: no postgresUrl was provided; run it under the integration project's globalSetup");
  }
  return url;
};

/**
 * Creates `<label>_<12 hex>` on the shared server, migrates it, and returns its URL and a `drop`.
 *
 * Vitest runs files in parallel and other builders share the server, so every integration file that needs tables
 * takes a database of its own. Created, not cloned: `CREATE DATABASE … TEMPLATE` refuses a template with sessions.
 *
 * If migrating fails, the database is dropped before the error is rethrown: the caller never received a `drop`. A
 * drop that fails too does not replace the migration's error. `options.migrate` replaces the migration, so a test can
 * make that path fail.
 */
export const freshDatabase = async (
  label = "fresh",
  options: { readonly migrate?: (url: string) => Promise<void> } = {},
): Promise<FreshDatabase> => {
  const serverUrl = sharedServerUrl();
  const safeLabel = label
    .toLowerCase()
    .replaceAll(/[^a-z0-9_]/g, "_")
    .slice(0, 40);
  const name = `${safeLabel}_${randomHex()}`;
  const url = new URL(serverUrl);
  url.pathname = `/${name}`;

  const drop = () => execOn(serverUrl, `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);

  await execOn(serverUrl, `CREATE DATABASE "${name}"`);
  try {
    await (options.migrate ?? migrateUrl)(url.toString());
  } catch (error) {
    await drop().catch(() => {});
    throw error;
  }
  return { name, url: url.toString(), drop };
};

/**
 * A scoped layer over a fresh database: building it creates and migrates the database, and releasing it closes the
 * pool (two connections) and then drops the database. Provides `Db`, `PgClient` and `SqlClient`.
 *
 * ```ts
 * layer(freshDatabaseLayer("append_only"))((it) => { … })
 * ```
 */
export const freshDatabaseLayer = (label: string): Layer.Layer<DbServices, SqlError> =>
  Layer.unwrap(
    Effect.acquireRelease(
      Effect.promise(() => freshDatabase(label)),
      (database) => Effect.promise(() => database.drop()),
    ).pipe(Effect.map((database) => dbLayerFor(database.url, 2))),
  );
