import { readdirSync } from "node:fs";
import { describe, expect, inject, it } from "@effect/vitest";
import { migrationsFolder } from "@kernel/db/migrate";
import { execOn, freshDatabase, freshDatabaseLayer, randomHex, runOn } from "@kernel/test-utils/freshDatabase";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql/SqlClient";

const onServer = <A extends object>(text: string): Promise<ReadonlyArray<A>> =>
  runOn(
    inject("postgresUrl"),
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      return yield* sql.unsafe<A>(text);
    }),
  );

const databasesNamed = async (prefix: string): Promise<ReadonlyArray<string>> =>
  (await onServer<{ datname: string }>(`SELECT datname FROM pg_database WHERE datname LIKE '${prefix}%'`)).map(
    (row) => row.datname,
  );

describe("freshDatabase", () => {
  it("creates a migrated database of its own, and drop removes it", async () => {
    const label = `fresh_ok_${randomHex()}`;
    const database = await freshDatabase(label);
    try {
      expect(await databasesNamed(label)).toEqual([database.name]);
      expect(database.name).toMatch(new RegExp(`^${label}_[0-9a-f]{12}$`));
      const migrations = await runOn(
        database.url,
        Effect.gen(function* () {
          const sql = yield* SqlClient;
          return yield* sql.unsafe<{ name: string }>(`SELECT name FROM drizzle.__drizzle_migrations`);
        }),
      );
      expect(migrations).toHaveLength(
        readdirSync(migrationsFolder, { withFileTypes: true }).filter((entry) => entry.isDirectory()).length,
      );
    } finally {
      await database.drop();
    }
    expect(await databasesNamed(label)).toEqual([]);
  }, 60_000);

  it("drops the database it created when migrating it fails, then rethrows", async () => {
    const label = `fresh_fail_${randomHex()}`;
    let createdBeforeFailure: ReadonlyArray<string> = [];
    await expect(
      freshDatabase(label, {
        migrate: async () => {
          createdBeforeFailure = await databasesNamed(label);
          throw new Error("migration failed on purpose");
        },
      }),
    ).rejects.toThrow("migration failed on purpose");
    expect(createdBeforeFailure).toHaveLength(1);
    expect(await databasesNamed(label)).toEqual([]);
  }, 60_000);

  it("rethrows the migration's error when the drop after it fails too", async () => {
    const label = `fresh_undroppable_${randomHex()}`;
    let name = "";
    const server = inject("postgresUrl");
    try {
      await expect(
        freshDatabase(label, {
          migrate: async (url) => {
            name = new URL(url).pathname.slice(1);
            // A template database cannot be dropped, so the cleanup drop fails after the migration has.
            await execOn(server, `ALTER DATABASE "${name}" IS_TEMPLATE true`);
            throw new Error("migration failed on purpose");
          },
        }),
      ).rejects.toThrow("migration failed on purpose");
      expect(await databasesNamed(label)).toEqual([name]);
    } finally {
      if (name !== "") {
        await execOn(server, `ALTER DATABASE "${name}" IS_TEMPLATE false`);
        await execOn(server, `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      }
    }
  }, 60_000);

  it("freshDatabaseLayer drops its database when its scope closes", async () => {
    const label = `fresh_layer_${randomHex()}`;
    const name = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(freshDatabaseLayer(label));
          const [{ database }] = yield* Effect.provide(
            Effect.gen(function* () {
              const sql = yield* SqlClient;
              return yield* sql.unsafe<{ database: string }>(`SELECT current_database() AS database`);
            }),
            context,
          );
          const present = yield* Effect.promise(() => databasesNamed(label));
          expect(present).toEqual([database]);
          return database;
        }),
      ),
    );
    expect(name.startsWith(`${label}_`)).toBe(true);
    expect(await databasesNamed(label)).toEqual([]);
  }, 60_000);

  it("freshDatabaseLayer drops its database when the effect inside its scope fails", async () => {
    const label = `fresh_layer_fail_${randomHex()}`;
    let seen: ReadonlyArray<string> = [];
    await expect(
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            yield* Layer.build(freshDatabaseLayer(label));
            seen = yield* Effect.promise(() => databasesNamed(label));
            return yield* Effect.die(new Error("failed inside the scope on purpose"));
          }),
        ),
      ),
    ).rejects.toThrow("failed inside the scope on purpose");
    expect(seen).toHaveLength(1);
    expect(await databasesNamed(label)).toEqual([]);
  }, 60_000);
});
