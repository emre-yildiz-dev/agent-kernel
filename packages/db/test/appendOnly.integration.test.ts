import { randomUUID } from "node:crypto";
import { assert, layer } from "@effect/vitest";
import { dbLayerFor, execOn, freshDatabaseLayer, randomHex, sharedServerUrl } from "@kernel/test-utils/freshDatabase";
import { outcomeOf } from "@kernel/test-utils/sqlState";
import { Context, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql/SqlClient";

/**
 * REQ-035, REQ-335, INV-25: PostgreSQL itself refuses every change to a recorded event or image, with SQLSTATE KR001,
 * for the app's role (a superuser) and for a role that holds every table privilege but is no superuser.
 *
 * The second role lives only in this file: no migration creates a role (INV-22). Its name ends in random hex, and it
 * is dropped after this file's database, on failure too: the layer acquires the role first, so it is released last.
 */

class AppRole extends Context.Service<AppRole, { readonly name: string; readonly password: string }>()(
  "test/AppRole",
) {}

const testLayer = Layer.unwrap(
  Effect.gen(function* () {
    const server = sharedServerUrl();
    const role = { name: `kernel_app_${randomHex()}`, password: randomHex() };
    yield* Effect.acquireRelease(
      Effect.promise(() =>
        execOn(server, `CREATE ROLE "${role.name}" LOGIN PASSWORD '${role.password}' NOSUPERUSER NOCREATEDB`),
      ),
      () => Effect.promise(() => execOn(server, `DROP ROLE IF EXISTS "${role.name}"`)),
    );
    return Layer.merge(freshDatabaseLayer("append_only"), Layer.succeed(AppRole, role));
  }),
);

/** One event and one image, each unique to the caller. */
const seed = Effect.gen(function* () {
  const sql = yield* SqlClient;
  const eventId = randomUUID();
  const bytesHex = Buffer.from(`image-${randomUUID()}`).toString("hex");
  yield* sql.unsafe(
    `INSERT INTO record.events (id, type, job_id, working_day, recorded_at, payload)
     VALUES ($1, 'JobReceived', $2, 1, now(), '{"n":1}')`,
    [eventId, randomUUID()],
  );
  const [image] = yield* sql.unsafe<{ id: string }>(
    `INSERT INTO record.images (id, media_type, bytes)
     VALUES (encode(sha256(decode($1, 'hex')), 'hex'), 'image/png', decode($1, 'hex')) RETURNING id`,
    [bytesHex],
  );
  return { eventId, imageId: image.id };
});

/** The rows as stored, as JSON text, to compare before and after. */
const snapshot = (ids: { eventId: string; imageId: string }) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const [row] = yield* sql.unsafe<{ rows: string }>(
      `SELECT (SELECT row_to_json(e)::text FROM record.events e WHERE id = $1)
           || (SELECT row_to_json(i)::text FROM record.images i WHERE id = $2) AS rows`,
      [ids.eventId, ids.imageId],
    );
    assert.isString(row.rows);
    return row.rows;
  });

/** Every change statement, each with the outcome it must have. */
const attempts = (ids: { eventId: string; imageId: string }) => [
  { statement: `UPDATE record.events SET type = 'Changed' WHERE id = '${ids.eventId}'`, expected: "KR001" },
  { statement: `UPDATE record.events SET type = 'Changed' WHERE false`, expected: "KR001" },
  { statement: `DELETE FROM record.events WHERE id = '${ids.eventId}'`, expected: "KR001" },
  { statement: `TRUNCATE record.events`, expected: "KR001" },
  {
    statement: `INSERT INTO record.events (id, type, working_day, recorded_at, payload)
                VALUES ('${ids.eventId}', 'X', 1, now(), '{}') ON CONFLICT (id) DO UPDATE SET type = 'Changed'`,
    expected: "KR001",
  },
  {
    statement: `INSERT INTO record.events (id, type, working_day, recorded_at, payload)
                VALUES ('${ids.eventId}', 'X', 1, now(), '{}') ON CONFLICT DO NOTHING`,
    expected: "ok",
  },
  { statement: `UPDATE record.images SET media_type = 'image/jpeg' WHERE id = '${ids.imageId}'`, expected: "KR001" },
  { statement: `DELETE FROM record.images WHERE id = '${ids.imageId}'`, expected: "KR001" },
  { statement: `TRUNCATE record.images`, expected: "KR001" },
];

/** Runs each attempt and returns `statement -> outcome`, for one readable assertion. */
const runAttempts = (ids: { eventId: string; imageId: string }) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const outcomes: Record<string, string> = {};
    const expected: Record<string, string> = {};
    for (const attempt of attempts(ids)) {
      outcomes[attempt.statement] = yield* outcomeOf(sql.unsafe(attempt.statement));
      expected[attempt.statement] = attempt.expected;
    }
    return { outcomes, expected };
  });

layer(testLayer, { timeout: 60_000 })("record is append-only", (it) => {
  it.effect("refuses every change by the DATABASE_URL role (a superuser), and the rows stay as they were", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const [{ rolsuper }] = yield* sql.unsafe<{ rolsuper: boolean }>(
        `SELECT rolsuper FROM pg_roles WHERE rolname = current_user`,
      );
      assert.isTrue(rolsuper);
      const ids = yield* seed;
      const before = yield* snapshot(ids);
      const { outcomes, expected } = yield* runAttempts(ids);
      assert.deepStrictEqual(outcomes, expected);
      assert.strictEqual(yield* snapshot(ids), before);
    }),
  );

  it.effect("refuses every change by a NOSUPERUSER role holding every table privilege, with KR001 not 42501", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const role = yield* AppRole;
      yield* sql.unsafe(`GRANT USAGE ON SCHEMA record TO "${role.name}"`);
      yield* sql.unsafe(
        `GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON ALL TABLES IN SCHEMA record TO "${role.name}"`,
      );
      const [{ database }] = yield* sql.unsafe<{ database: string }>(`SELECT current_database() AS database`);
      const url = new URL(sharedServerUrl());
      url.pathname = `/${database}`;
      url.username = role.name;
      url.password = role.password;

      const ids = yield* seed;
      const before = yield* snapshot(ids);
      const asRole = Effect.gen(function* () {
        const roleSql = yield* SqlClient;
        const [{ rolsuper, user }] = yield* roleSql.unsafe<{ rolsuper: boolean; user: string }>(
          `SELECT rolsuper, current_user AS user FROM pg_roles WHERE rolname = current_user`,
        );
        assert.isFalse(rolsuper);
        assert.strictEqual(user, role.name);
        return yield* runAttempts(ids);
      }).pipe(Effect.provide(dbLayerFor(url.toString())));
      const { outcomes, expected } = yield* asRole;
      assert.deepStrictEqual(outcomes, expected);
      assert.strictEqual(yield* snapshot(ids), before);
    }),
  );

  it.effect("refuses every change even with session_replication_role = replica (triggers are ENABLE ALWAYS)", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const ids = yield* seed;
      const before = yield* snapshot(ids);
      const statements = [
        `UPDATE record.events SET type = 'Changed' WHERE id = '${ids.eventId}'`,
        `DELETE FROM record.events WHERE id = '${ids.eventId}'`,
        `TRUNCATE record.events`,
      ];
      const outcomes: Array<string> = [];
      for (const statement of statements) {
        // One transaction holds one connection, so the SET applies to the statement; SET LOCAL resets at its end.
        outcomes.push(
          yield* outcomeOf(
            sql.withTransaction(
              Effect.gen(function* () {
                yield* sql.unsafe(`SET LOCAL session_replication_role = replica`);
                const [{ mode }] = yield* sql.unsafe<{ mode: string }>(
                  `SELECT current_setting('session_replication_role') AS mode`,
                );
                assert.strictEqual(mode, "replica");
                yield* sql.unsafe(statement);
              }),
            ),
          ),
        );
      }
      assert.deepStrictEqual(outcomes, ["KR001", "KR001", "KR001"]);
      const [{ mode }] = yield* sql.unsafe<{ mode: string }>(
        `SELECT current_setting('session_replication_role') AS mode`,
      );
      assert.strictEqual(mode, "origin");
      assert.strictEqual(yield* snapshot(ids), before);
    }),
  );

  it.effect("refuses an image whose id is not the SHA-256 of its bytes", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const outcome = yield* outcomeOf(
        sql.unsafe(
          `INSERT INTO record.images (id, media_type, bytes) VALUES ($1, 'image/png', decode('00ff', 'hex'))`,
          ["0".repeat(64)],
        ),
      );
      assert.strictEqual(outcome, "23514");
      const upper = yield* outcomeOf(
        sql.unsafe(
          `INSERT INTO record.images (id, media_type, bytes)
           VALUES (upper(encode(sha256(decode('00fe', 'hex')), 'hex')), 'image/png', decode('00fe', 'hex'))`,
        ),
      );
      assert.strictEqual(upper, "23514");
    }),
  );
});
