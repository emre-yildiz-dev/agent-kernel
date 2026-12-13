import { DbConfig } from "@kernel/config/DbConfig";
import { DbLive } from "@kernel/db/DbLive";
import { Effect, Layer, Redacted } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import type { TestProject } from "vitest/node";

/**
 * The integration project's set-up: it hands the shared compose server's URL to every test file.
 *
 * The URL comes from `DbConfig` (`DATABASE_URL`, else the compose database on `KERNEL_PG_PORT`). A `SELECT 1` proves
 * the server answers before any file starts, so a stopped server fails once, here, and not in every file.
 *
 * It never migrates that database. A test that needs tables takes a database of its own from `freshDatabase`, which
 * creates, migrates and drops it; the shared `kernel` database belongs to the developer and to other builders.
 *
 * `provide("postgresUrl", …)` is the only channel to the tests: they read it with `inject("postgresUrl")`. The key is
 * declared on vitest's `ProvidedContext` in `./freshDatabase.ts`, which every test that injects it imports.
 */
export async function setup({ provide }: TestProject) {
  const url = await Effect.runPromise(
    Effect.gen(function* () {
      const config = yield* DbConfig;
      return Redacted.value(config.url);
    }).pipe(Effect.provide(DbConfig.layer)),
  );

  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      yield* sql.unsafe("SELECT 1");
    }).pipe(
      Effect.provide(
        DbLive.pipe(
          Layer.provide(
            Layer.succeed(DbConfig, { url: Redacted.make(url), poolSize: 1, statementTimeoutMillis: 10_000 }),
          ),
        ),
      ),
    ),
  );

  provide("postgresUrl", url);
}
