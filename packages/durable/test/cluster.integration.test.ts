import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { PgClient } from "@effect/sql-pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "@effect/vitest";
import { type FreshDatabase, freshDatabase } from "@kernel/test-utils/freshDatabase";
import { Effect, Redacted } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import {
  type BunChild,
  deadline,
  killAll,
  listeningPorts,
  spawnBun,
  TWO_PROCESS_TEST_TIMEOUT,
} from "./support/processes.js";

/**
 * The durable engine across two real `bun` processes (INV-4, AD-4): `fixtures/runner.ts` is the worker
 * (`WorkflowRunnerLive`, the only runner, no listener) and `fixtures/client.ts` is the server (`WorkflowClientLive`,
 * storage only). They share nothing but this file's PostgreSQL database.
 *
 * The cases run one after another, and `afterEach` SIGKILLs every child before the next starts: two runners alive at
 * once share one identity, and the second is a standby that executes nothing.
 *
 * The file runs on a DATABASE OF ITS OWN (`freshDatabase`): vitest runs files in parallel, and advisory locks and the
 * `cluster_runners` row are per database. Its runner identity is a random port in 40000-59999, which nothing binds.
 *
 * Flake budget: children poll every 100 ms, the client polls every 100 ms, step B sleeps 1.5 s, and every wait is
 * `waitForLine` or a bounded `eventually`, never a fixed sleep.
 */

const TEST_TIMEOUT = TWO_PROCESS_TEST_TIMEOUT;
const STEP_SLEEP_MILLIS = 1_500;
const RUNNER_HOST = "127.0.0.1";
const RUNNER_PORT = 40_000 + Math.floor(Math.random() * 20_000);
const RUNNER_ADDRESS = `${RUNNER_HOST}:${RUNNER_PORT}`;

/** The bound on the seconds a replacement runner takes to start the interrupted step again. */
const RESUME_BOUND_SECONDS = 30;

const CLUSTER_TABLES = [
  "cluster_locks",
  "cluster_messages",
  "cluster_migrations",
  "cluster_replies",
  "cluster_runner_migrations",
  "cluster_runners",
];

let database: FreshDatabase;

beforeAll(async () => {
  database = await freshDatabase("durable_cluster");
}, 60_000);

afterEach(killAll);

afterAll(async () => {
  await killAll();
  await database?.drop();
});

const envFor = (url: string, extra: Readonly<Record<string, string>> = {}): Record<string, string> => ({
  DATABASE_URL: url,
  CLUSTER_POOL_SIZE: "4",
  CLUSTER_POLL_INTERVAL_MS: "100",
  CLUSTER_RUNNER_HOST: RUNNER_HOST,
  CLUSTER_RUNNER_PORT: String(RUNNER_PORT),
  ...extra,
});

/**
 * A log line at WARN or above, as the default logger prints it (`[21:58:23.013] WARN (#2): …`, likewise `ERROR` and
 * `FATAL`), or a line of a stack trace (`    at …`, `error: …`).
 */
const isTrouble = (line: string): boolean =>
  /^\[[^\]]*\] (?:WARN|ERROR|FATAL) \(/.test(line) || /^\s+at\s/.test(line) || /^error:/i.test(line);

/** An execution id no other case (or earlier run of this file) has used. */
const freshId = (label: string): string => `${label}-${randomUUID()}`;

const spawnRunner = (url: string, extra: Readonly<Record<string, string>> = {}): BunChild =>
  spawnBun("runner.ts", envFor(url, extra), [String(STEP_SLEEP_MILLIS)]);

const startRunner = async (
  left: () => number,
  extra: Readonly<Record<string, string>> = {},
  url = database.url,
): Promise<BunChild> => {
  const runner = spawnRunner(url, extra);
  await runner.waitForLine("RUNNER READY", left());
  return runner;
};

/** A client that gives up (printing `RESULT timeout:<state>`) just before the case's own deadline. */
const startClient = (
  left: () => number,
  command: "two-steps" | "twice",
  id: string,
  extra: Readonly<Record<string, string>> = {},
  url = database.url,
): BunChild => spawnBun("client.ts", envFor(url, extra), [command, id, String(Math.max(1_000, left() - 2_000))]);

const count = (lines: ReadonlyArray<string>, line: string): number => lines.filter((l) => l === line).length;

const queryOn = <A extends object>(url: string, text: string): Promise<ReadonlyArray<A>> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      return yield* sql.unsafe<A>(text);
    }).pipe(Effect.provide(PgClient.layer({ url: Redacted.make(url), maxConnections: 1 }))),
  );

const query = <A extends object>(text: string) => queryOn<A>(database.url, text);

/** The stored `run` requests of the fixture workflow whose payload names `id`. */
const runRows = (id: string, url = database.url) =>
  queryOn<{ id: string }>(
    url,
    `SELECT id::text AS id FROM cluster.cluster_messages
     WHERE entity_type = 'Workflow/cluster-fixture/two-steps@1' AND tag = 'run' AND payload LIKE '%${id}%'`,
  );

describe("one runner process and one storage-only client process", () => {
  it(
    "REQ-055 then REQ-056: the client stores the start and executes nothing; the runner, up later, completes it",
    async () => {
      const left = deadline();
      const id = freshId("client-first");

      // REQ-055: no runner is alive. The client stores one `run` request and polls; nothing executes.
      const client = startClient(left, "two-steps", id);
      await client.waitForLine(/^EXECUTED /, left());
      expect(await client.waitForLine(/^POLLED /, left()), client.transcript()).not.toBe("POLLED Complete");
      expect(await runRows(id), client.transcript()).toHaveLength(1);
      expect(
        client.stdout.filter((line) => line.startsWith("STEP-")),
        client.transcript(),
      ).toEqual([]);

      // REQ-056: the runner comes up later and completes the execution; the step lines appear only in its output.
      const runner = await startRunner(left);
      const result = await client.waitForLine(/^RESULT /, left());
      const transcripts = `${client.transcript()}\n${runner.transcript()}`;
      expect(result, transcripts).toBe(`RESULT ok:${id}`);
      expect(count(runner.stdout, `STEP-A ${id}`), transcripts).toBe(1);
      expect(count(runner.stdout, `STEP-B-START ${id}`), transcripts).toBe(1);
      expect(count(runner.stdout, `STEP-B-END ${id}`), transcripts).toBe(1);
      expect(
        client.stdout.filter((line) => line.startsWith("STEP-")),
        transcripts,
      ).toEqual([]);
      expect(await runRows(id)).toHaveLength(1);
    },
    TEST_TIMEOUT,
  );

  it(
    "INV-4: a runner killed mid-step is replaced by one of the same identity; the finished step does not run again",
    async () => {
      const left = deadline();
      const id = freshId("killed-mid-step");
      const first = await startRunner(left);
      const client = startClient(left, "two-steps", id);

      await first.waitForLine(`STEP-B-START ${id}`, left());
      first.kill("SIGKILL");
      expect((await first.exited).signal).toBe("SIGKILL");
      // The kill landed inside step B, or this case proves nothing about a step running again.
      expect(first.stdout, first.transcript()).not.toContain(`STEP-B-END ${id}`);

      // The SAME configured identity (host and port): the worker restarted in place.
      const spawned = Date.now();
      const second = spawnRunner(database.url);
      const readyAt = second.waitForLine("RUNNER READY", left()).then(() => Date.now());
      const restartedAt = second.waitForLine(`STEP-B-START ${id}`, left()).then(() => Date.now());
      const [ready, restarted] = await Promise.all([readyAt, restartedAt]);
      // The step can start again while the last layers are still being built, before RUNNER READY: then it is 0.
      const resumeSeconds = Math.max(0, restarted - ready) / 1000;
      const result = await client.waitForLine(/^RESULT /, left());

      const transcripts = `${client.transcript()}\n${first.transcript()}\n${second.transcript()}`;
      const both = [...first.stdout, ...second.stdout];
      expect(result, transcripts).toBe(`RESULT ok:${id}`);
      expect(count(both, `STEP-A ${id}`), transcripts).toBe(1);
      // Step B was interrupted, so it ran again from its beginning on the second runner (INV-5 allows it).
      expect(count(both, `STEP-B-START ${id}`), transcripts).toBe(2);
      expect(count(both, `STEP-B-END ${id}`), transcripts).toBe(1);
      expect(second.stdout, transcripts).toContain(`STEP-B-END ${id}`);
      // Reported, and bounded: the seconds from the second runner's RUNNER READY to its STEP-B-START.
      console.log(
        `RESUME SECONDS ${resumeSeconds.toFixed(2)} after RUNNER READY, ${((restarted - spawned) / 1000).toFixed(2)} after spawn`,
      );
      expect(resumeSeconds, transcripts).toBeLessThan(RESUME_BOUND_SECONDS);
    },
    TEST_TIMEOUT,
  );

  it(
    "REQ-057: two starts with one key are one execution, and its steps run once",
    async () => {
      const left = deadline();
      const id = freshId("same-key");
      const runner = await startRunner(left);
      const client = startClient(left, "twice", id);

      const result = await client.waitForLine(/^RESULT /, left());
      const transcripts = `${client.transcript()}\n${runner.transcript()}`;
      expect(result, transcripts).toBe(`RESULT ok:${id}`);
      const executed = client.stdout.filter((line) => line.startsWith("EXECUTED "));
      expect(executed, transcripts).toHaveLength(2);
      expect(executed[0], transcripts).toBe(executed[1]);
      expect(await runRows(id)).toHaveLength(1);
      expect(count(runner.stdout, `STEP-A ${id}`), transcripts).toBe(1);
      expect(count(runner.stdout, `STEP-B-END ${id}`), transcripts).toBe(1);
    },
    TEST_TIMEOUT,
  );

  it(
    "INV-4: PORT, HOST, LISTEN_HOST and SHARD_GROUPS in the environment change nothing, and the runner listens on no port",
    async () => {
      // What container platforms set routinely, plus a shard group that owns nothing. SHARD_GROUPS is pinned by the
      // execution completing at all; HOST and PORT by the registered identity; the listener by `listeningPorts`.
      const hostile = { PORT: "3000", HOST: "0.0.0.0", LISTEN_HOST: "0.0.0.0", SHARD_GROUPS: "x" };
      const left = deadline();
      const id = freshId("ambient-env");
      const runner = await startRunner(left, hostile);
      const client = startClient(left, "two-steps", id, hostile);

      const result = await client.waitForLine(/^RESULT /, left());
      expect(result, `${client.transcript()}\n${runner.transcript()}`).toBe(`RESULT ok:${id}`);
      // Asked of the runner's own pid, not of the machine: :3000 may well be someone else's.
      expect(await listeningPorts(runner.pid)).toEqual([]);
      const runners = await query<{ address: string }>(
        "SELECT DISTINCT address FROM cluster.cluster_runners ORDER BY address",
      );
      expect(runners.map((row) => row.address)).toEqual([RUNNER_ADDRESS]);
    },
    TEST_TIMEOUT,
  );

  it(
    "INV-4: after a runner boots, the six cluster_* tables are in schema cluster and none in public",
    async () => {
      await startRunner(deadline());
      const rows = await query<{ table_schema: string; table_name: string }>(
        "SELECT table_schema, table_name FROM information_schema.tables WHERE table_name LIKE 'cluster\\_%' ORDER BY table_name",
      );
      expect(rows.map((row) => row.table_schema)).toEqual(Array(6).fill("cluster"));
      expect(rows.map((row) => row.table_name)).toEqual(CLUSTER_TABLES);
    },
    TEST_TIMEOUT,
  );

  it(
    "INV-4: a client and a runner started in the same tick on a database with no cluster_* table, three times",
    async () => {
      // Upstream's migrator tolerates the race (a failed create passes when the table then exists; each migration
      // run holds an exclusive table lock). Measured here on three fresh databases. A failure is reported, never
      // worked around with a retry or an ordering.
      for (let round = 1; round <= 3; round++) {
        const left = deadline(TEST_TIMEOUT / 3);
        const fresh = await freshDatabase(`durable_first_start_${round}`);
        try {
          const before = await queryOn<{ n: string }>(
            fresh.url,
            "SELECT count(*)::text AS n FROM information_schema.tables WHERE table_name LIKE 'cluster\\_%'",
          );
          expect(before[0]?.n).toBe("0");

          const id = freshId(`first-start-${round}`);
          const runner = spawnRunner(fresh.url);
          const client = startClient(left, "two-steps", id, {}, fresh.url);
          await runner.waitForLine("RUNNER READY", left());
          const result = await client.waitForLine(/^RESULT /, left());

          const transcripts = `round ${round}\n${client.transcript()}\n${runner.transcript()}`;
          expect(result, transcripts).toBe(`RESULT ok:${id}`);
          // Booted without error: no WARN or ERROR log line and no stack trace in either child's output. A migration
          // conflict that upstream logs and survives would show here.
          for (const child of [runner, client]) {
            expect([...child.stdout, ...child.stderr].filter(isTrouble), transcripts).toEqual([]);
          }
          expect(count(runner.stdout, `STEP-A ${id}`), transcripts).toBe(1);
          expect(count(runner.stdout, `STEP-B-END ${id}`), transcripts).toBe(1);
          expect(await runRows(id, fresh.url)).toHaveLength(1);
          const tables = await queryOn<{ table_schema: string; table_name: string }>(
            fresh.url,
            "SELECT table_schema, table_name FROM information_schema.tables WHERE table_name LIKE 'cluster\\_%' ORDER BY table_name",
          );
          expect(tables.map((row) => row.table_schema)).toEqual(Array(6).fill("cluster"));
          expect(tables.map((row) => row.table_name)).toEqual(CLUSTER_TABLES);
        } finally {
          await killAll();
          await fresh.drop();
        }
      }
    },
    TEST_TIMEOUT,
  );
});

/**
 * The positive control for `listeningPorts`, which the ambient-environment case asserts is EMPTY for the runner.
 * Without it, a broken probe (`lsof` missing, `/proc` unreadable) would return `[]` and pass that assertion.
 */
describe("the process helper", () => {
  it("listeningPorts reports a port this process is listening on", async () => {
    const server = createServer();
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    try {
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("no TCP address");
      expect(await listeningPorts(process.pid)).toContain(address.port);
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });

  it("every process fixture imports ./lifeline.js before anything else", () => {
    const dir = fileURLToPath(new URL("./fixtures/", import.meta.url));
    const entryPoints = readdirSync(dir).filter((file) =>
      readFileSync(`${dir}${file}`, "utf8").includes("console.log(`FIXTURE "),
    );
    expect(entryPoints.sort()).toEqual(["client.ts", "runner.ts"]);
    for (const file of entryPoints) {
      expect(/^import\s[^\n]*$/m.exec(readFileSync(`${dir}${file}`, "utf8"))?.[0], file).toBe(
        'import "./lifeline.js";',
      );
    }
  });
});
