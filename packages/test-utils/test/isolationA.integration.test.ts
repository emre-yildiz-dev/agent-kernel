import { randomUUID } from "node:crypto";
import { assert, layer } from "@effect/vitest";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";

/**
 * REQ-037. This file and its twin (isolationB) run in parallel and insert the same logical key. Each has a
 * database of its own, so neither sees a repeat and each reads back exactly its own one row.
 */
layer(freshDatabaseLayer("isolation_a"), { timeout: 60_000 })("isolation A", (it) => {
  it.effect("sees exactly its own row for a logical key the other file also inserts", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const id = randomUUID();
      yield* sql.unsafe(
        `INSERT INTO record.events (id, type, execution_id, step_name, working_day, recorded_at, payload)
         VALUES ($1, 'JobReceived', 'isolation', 'entry', 1, now(), '{}')`,
        [id],
      );
      const rows = yield* sql.unsafe<{ id: string }>(
        `SELECT id FROM record.events WHERE execution_id = 'isolation' AND step_name = 'entry'`,
      );
      assert.deepStrictEqual(
        rows.map((row) => row.id),
        [id],
      );
    }),
  );
});
