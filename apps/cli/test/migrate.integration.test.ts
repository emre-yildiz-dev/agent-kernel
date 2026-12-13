/**
 * The `migrate` command as the box runs it (story 82; REQ-436, REQ-481): a role that is not a superuser, owning an
 * empty database, runs `runMigrate` twice. CI's other tests migrate as the superuser; this one is the plain owner.
 *
 * The role and the database carry a random suffix: the server is shared with other worktrees.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "@effect/vitest";
import { execOn, randomHex, runOn, sharedServerUrl } from "@kernel/test-utils/freshDatabase";
import { Cause, ConfigProvider, Effect, Exit } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import migrateCommand, { runMigrate } from "../src/commands/migrate.js";

const TIMEOUT = 120_000;

const SCHEMAS = ["archive", "auth", "cluster", "memory", "projection", "record", "settings", "sim"];

const role = `migrate_${randomHex()}`;
const password = `${randomHex()}${randomHex()}`;
const database = `migrate_${randomHex()}`;

/** The shared server's URL as the role, on its own database. */
const roleUrl = (): string => {
  const url = new URL(sharedServerUrl());
  url.username = role;
  url.password = password;
  url.pathname = `/${database}`;
  return url.toString();
};

const withUrl = <A, E>(effect: Effect.Effect<A, E>, url: string) =>
  effect.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { DATABASE_URL: url } }))));

const query = <A>(url: string, statement: string) =>
  runOn(
    url,
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      return (yield* sql.unsafe(statement)) as unknown as ReadonlyArray<A>;
    }),
  );

const journalRows = async (url: string) =>
  Number((await query<{ n: string }>(url, "SELECT count(*)::text AS n FROM drizzle.__drizzle_migrations"))[0]?.n);

beforeAll(async () => {
  const server = sharedServerUrl();
  await execOn(server, `CREATE ROLE "${role}" LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE`);
  await execOn(server, `CREATE DATABASE "${database}" OWNER "${role}"`);
}, TIMEOUT);

afterAll(async () => {
  const server = sharedServerUrl();
  await execOn(server, `DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
  await execOn(server, `DROP ROLE IF EXISTS "${role}"`);
}, TIMEOUT);

describe("migrate, as a plain owner of an empty database", () => {
  it.live(
    "creates the eight schemas, changes nothing on a second run, and leaves the role CREATE and USAGE on cluster",
    () =>
      Effect.gen(function* () {
        const url = roleUrl();
        const superuser = (yield* Effect.promise(() =>
          query<{ s: boolean }>(url, "SELECT rolsuper AS s FROM pg_roles WHERE rolname = current_user"),
        ))[0];
        expect(superuser?.s).toBe(false);

        yield* withUrl(runMigrate, url);
        const schemas = yield* Effect.promise(() =>
          query<{ nspname: string }>(
            url,
            `SELECT nspname FROM pg_namespace WHERE nspname IN (${SCHEMAS.map((s) => `'${s}'`).join(", ")}) ORDER BY 1`,
          ),
        );
        expect(schemas.map((row) => row.nspname)).toEqual(SCHEMAS);
        const applied = yield* Effect.promise(() => journalRows(url));
        expect(applied).toBeGreaterThan(0);

        yield* withUrl(runMigrate, url);
        expect(yield* Effect.promise(() => journalRows(url))).toBe(applied);

        const privileges = yield* Effect.promise(() =>
          query<{ create: boolean; usage: boolean }>(
            url,
            `SELECT has_schema_privilege('${role}', 'cluster', 'CREATE') AS "create",
                    has_schema_privilege('${role}', 'cluster', 'USAGE') AS usage`,
          ),
        );
        expect(privileges[0]).toEqual({ create: true, usage: true });
        yield* Effect.promise(() => query(url, "CREATE TABLE cluster.t (x int)"));
      }),
    TIMEOUT,
  );

  it.live(
    "a missing database: prints `migrate failed: <Tag>` only, sets exit code 1, and creates no database",
    () =>
      Effect.gen(function* () {
        // A database that does not exist fails under password and trust authentication alike (CI uses trust).
        const missing = `migrate_missing_${randomHex()}`;
        const url = new URL(roleUrl());
        url.pathname = `/${missing}`;

        // CONTROL: the raw failure of `runMigrate` names the database, so the check on stderr below can see a leak.
        const raw = yield* Effect.exit(withUrl(runMigrate, url.toString()));
        expect(Exit.isFailure(raw)).toBe(true);
        if (Exit.isFailure(raw)) expect(Cause.pretty(raw.cause)).toContain(missing);

        const errors: Array<string> = [];
        const before = process.exitCode;
        yield* Effect.acquireUseRelease(
          Effect.sync(() =>
            vi.spyOn(console, "error").mockImplementation((...args: Array<unknown>) => {
              errors.push(args.map(String).join(" "));
            }),
          ),
          () => withUrl(migrateCommand, url.toString()),
          (spy) =>
            Effect.sync(() => {
              spy.mockRestore();
            }),
        );
        const exitCode = process.exitCode;
        process.exitCode = before;
        // One line, a tag and nothing else.
        expect(errors).toHaveLength(1);
        expect(errors[0]).toMatch(/^migrate failed: [A-Za-z]+$/);
        expect(errors[0]).not.toContain(missing);
        expect(exitCode).toBe(1);
        const created = yield* Effect.promise(() =>
          query<{ n: string }>(
            sharedServerUrl(),
            `SELECT count(*)::text AS n FROM pg_database WHERE datname = '${missing}'`,
          ),
        );
        expect(created[0]?.n).toBe("0");
      }),
    TIMEOUT,
  );
});
