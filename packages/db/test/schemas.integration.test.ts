import { assert, layer } from "@effect/vitest";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";

const OWNERS = ["archive", "auth", "cluster", "memory", "projection", "record", "settings", "sim"];

layer(freshDatabaseLayer("schemas"), { timeout: 60_000 })("migrated database", (it) => {
  it.effect("has one schema per owner", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const rows = yield* sql.unsafe<{ nspname: string }>(
        `SELECT nspname FROM pg_namespace WHERE nspname = ANY($1) ORDER BY nspname`,
        [OWNERS],
      );
      assert.deepStrictEqual(
        rows.map((row) => row.nspname),
        OWNERS,
      );
    }),
  );

  it.effect("has the record and projection tables", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const rows = yield* sql.unsafe<{ name: string }>(
        `SELECT table_schema || '.' || table_name AS name FROM information_schema.tables
         WHERE table_schema IN ('record', 'projection') ORDER BY 1`,
      );
      assert.deepStrictEqual(
        rows.map((row) => row.name),
        [
          "projection.energy",
          "projection.jobs",
          "projection.judged_pool",
          "projection.ladder",
          "projection.queue",
          "record.events",
          "record.images",
        ],
      );
    }),
  );

  it.effect("has the tables of the memory, archive, settings, auth and sim schemas", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const rows = yield* sql.unsafe<{ name: string }>(
        `SELECT table_schema || '.' || table_name AS name FROM information_schema.tables
         WHERE table_schema IN ('memory', 'archive', 'settings', 'auth', 'sim') ORDER BY 1`,
      );
      assert.deepStrictEqual(
        rows.map((row) => row.name),
        [
          "archive.precedents",
          "auth.sessions",
          "auth.users",
          "memory.merges",
          "memory.precedents",
          "memory.proposals",
          "memory.reviews",
          "memory.versions",
          "settings.bundle_versions",
          "settings.confirmations",
          "settings.operator_changes",
          "settings.policy_versions",
          "settings.price_lists",
          "settings.promotions",
          "sim.right_answers",
        ],
      );
    }),
  );

  it.effect("records the seven migrations in drizzle-kit's journal table", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const rows = yield* sql.unsafe<{ name: string }>(`SELECT name FROM drizzle.__drizzle_migrations ORDER BY id`);
      assert.deepStrictEqual(
        rows.map((row) => row.name.replace(/^\d+_/, "")),
        [
          "record_and_projections",
          "append_only",
          "owner_schemas",
          "judged_pool_outcome_nullable",
          "one_outcome_per_job",
          "retiring_version",
          "session_absolute_end",
        ],
      );
    }),
  );
});
