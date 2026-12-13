/**
 * The measure command as a process (story 35): REQ-154 and REQ-154b end to end. A fresh database is bootstrapped in
 * simulation by the bootstrap command as a process; the server and the worker are spawned by path from their own test
 * fixtures (never imported); then `measure-throughput` runs as a process against the server, with a small count.
 *
 * The assertions read the database directly: the command's `executions` is the number of outcomes the record holds
 * for the jobs it sent.
 */
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { type FreshDatabase, freshDatabase, runOn } from "@kernel/test-utils/freshDatabase";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { type BunChild, killAll, spawnBun } from "./support/processes.js";

const TIMEOUT = 600_000;
const PASSWORD = "measure-cli-password-35";
const SECRET = "a-session-secret-of-at-least-32-chars!";
const CLI = "apps/cli/src/bin.ts";
const COUNT = 6;
const PREFIX = "TP35";
const POLL_MS = "100";
const WAIT_SECONDS = 300;

/** Twelve model flags with scripted references and no error profile (model ids in tests only, AD-10). */
const modelFlags = ["student", "teacher", "scoring"].flatMap((level) => [
  `--${level}`,
  `scripted:receipts-${level}`,
  `--${level}-input`,
  "1",
  `--${level}-output`,
  "1",
  `--${level}-max-output`,
  "4096",
]);

let database: FreshDatabase;
let base = "";
let server: BunChild;
let worker: BunChild;

const freePort = (): number => {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = probe.port;
  probe.stop(true);
  return port;
};

/** The environment of a CLI run: the database, the seed password and the worker's poll interval, nothing inherited. */
const cliEnv = () => ({
  DATABASE_URL: database.url,
  SEED_USER_PASSWORD: PASSWORD,
  AUTH_ARGON2_MEMORY_COST: "8192",
  AUTH_ARGON2_TIME_COST: "1",
  TELEMETRY_EXPORT: "false",
  CLUSTER_POLL_INTERVAL_MS: POLL_MS,
});

/** Runs the CLI with `args` to its end. */
const cli = async (args: ReadonlyArray<string>) => {
  const child = spawnBun(CLI, args, cliEnv());
  const exit = await child.exited;
  return { child, exit };
};

const query = <T extends object>(text: string) =>
  runOn(
    database.url,
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      return (yield* sql.unsafe(text)) as unknown as ReadonlyArray<T>;
    }),
  );

const countOf = async (type: string) =>
  (await query<{ readonly type: string }>(`select type from record.events where type = '${type}'`)).length;

const outcomesHeld = async () => (await countOf("DecisionIssued")) + (await countOf("HandedOff"));

const nonEmpty = (lines: ReadonlyArray<string>) => lines.filter((line) => line.trim() !== "");

beforeAll(async () => {
  database = await freshDatabase("cli_measure_throughput");
  const boot = await cli(["bootstrap", "--mode", "simulation", ...modelFlags]);
  if (boot.exit.code !== 0) throw new Error(`bootstrap failed\n${boot.child.transcript()}`);

  const port = freePort();
  base = `http://127.0.0.1:${port}`;
  server = spawnBun("apps/server/test/fixtures/server.ts", [], {
    DATABASE_URL: database.url,
    AUTH_SECRET: SECRET,
    PORT: String(port),
    TELEMETRY_EXPORT: "false",
    OTEL_ENDPOINT: "http://127.0.0.1:9",
    DB_POOL_SIZE: "4",
    CLUSTER_POOL_SIZE: "2",
  });
  worker = spawnBun("apps/worker/test/fixtures/worker.ts", [], {
    DATABASE_URL: database.url,
    CLUSTER_POLL_INTERVAL_MS: POLL_MS,
    CLUSTER_POOL_SIZE: "4",
    TELEMETRY_EXPORT: "false",
    OTEL_ENDPOINT: "http://127.0.0.1:9",
  });
  const deadline = Date.now() + 60_000;
  while (true) {
    if (server.ended()) throw new Error(`the server exited\n${server.transcript()}`);
    if (Date.now() > deadline) throw new Error(`the server did not answer\n${server.transcript()}`);
    const up = await fetch(`${base}/api/exports/session`).then(
      () => true,
      () => false,
    );
    if (up) break;
    await Bun.sleep(100);
  }
}, 120_000);

afterAll(async () => {
  await killAll();
  await database?.drop();
}, 60_000);

describe("just cli measure-throughput", () => {
  it.each([
    [["--count", "0"], "ArgumentsRefused"],
    [["--golden", "1"], "ArgumentsRefused"],
    [["--prefix", "tp"], "PrefixRefused"],
    [["--concurrency", "0"], "ArgumentsRefused"],
    [["--concurrency", "65"], "ArgumentsRefused"],
    [["--prefix", "A".repeat(44)], "PrefixRefused"],
  ])(
    "REQ-154b: %j is refused with %s and nothing is sent",
    async (args, tag) => {
      const run = await cli(["measure-throughput", ...args, "--server", base]);
      expect(run.exit.code, run.child.transcript()).toBe(1);
      expect(run.child.stderr).toEqual([`measure-throughput refused: ${tag}`]);
      expect(nonEmpty(run.child.stdout)).toEqual([]);
      expect(await countOf("JobReceived")).toBe(0);
      expect(await countOf("PolicyVersionStored")).toBe(0);
    },
    60_000,
  );

  it(
    "REQ-154: a load prints executions a minute beside the poll interval and the step count; every job has an outcome",
    async () => {
      const run = await cli([
        "measure-throughput",
        "--count",
        String(COUNT),
        "--prefix",
        PREFIX,
        "--server",
        base,
        "--wait-seconds",
        String(WAIT_SECONDS),
      ]);
      const transcript = [run.child.transcript(), worker.ended() ? worker.transcript() : ""].join("\n");
      expect(run.exit.code, transcript).toBe(0);
      expect(run.child.stderr, transcript).toEqual([]);
      const lines = nonEmpty(run.child.stdout);
      // What the command printed, for the reader of the test's output (the number of record is not taken here).
      console.log(lines.join("\n"));
      expect(lines, transcript).toHaveLength(9);
      const [executions, window, rate, posting, bound, poll, steps, stepsMax, outcomes] = lines;
      expect(executions).toBe(`executions ${COUNT}`);
      expect(window).toMatch(/^window-seconds \d+\.\d{3}$/);
      expect(rate).toMatch(/^executions-a-minute \d+\.\d{2}$/);
      expect(Number(rate?.split(" ")[1])).toBeGreaterThan(0);
      expect(posting).toMatch(/^posting-seconds \d+\.\d{3} \(first to last JobReceived/);
      expect(Number(posting?.split(" ")[1])).toBeLessThanOrEqual(Number(window?.split(" ")[1]));
      expect(bound).toMatch(/^bound (sender|engine) \(posting took \d+% of the window/);
      expect(poll).toMatch(/^poll-interval-ms 100 \(CLUSTER_POLL_INTERVAL_MS as this process reads it/);
      expect(steps).toMatch(/^steps-of-one-job \d+(\.5)?$/);
      expect(Number(steps?.split(" ")[1])).toBeGreaterThan(1);
      expect(Number(stepsMax?.split(" ")[1])).toBeGreaterThanOrEqual(Number(steps?.split(" ")[1]));
      expect(outcomes).toMatch(/^outcomes accept=\d+ reject=\d+ handed-off=\d+ pending=0 refused=0$/);
      const sum = [...(outcomes ?? "").matchAll(/=(\d+)/g)].reduce((total, match) => total + Number(match[1]), 0);
      expect(sum).toBe(COUNT);

      // The number counts what the record holds: one outcome per job of the load, and one policy sent. No golden
      // set was loaded: its 30 jobs would be received too.
      expect(await countOf("JobReceived")).toBe(COUNT);
      expect(await outcomesHeld()).toBe(COUNT);
      expect(await countOf("PolicyVersionStored")).toBe(1);
      // The outcomes line is read from the record: its accept and reject counts are the decisions stored.
      const decided = await query<{ readonly outcome: string; readonly n: string }>(
        `select payload->>'outcome' as outcome, count(*)::text as n from record.events
          where type = 'DecisionIssued' group by 1`,
      );
      const countOfOutcome = (o: string) => Number(decided.find((d) => d.outcome === o)?.n ?? 0);
      expect(outcomes).toContain(`accept=${countOfOutcome("accept")} reject=${countOfOutcome("reject")} `);
    },
    TIMEOUT,
  );

  it(
    "REQ-154: --concurrency posts a load with several posts in flight; every job still has one outcome",
    async () => {
      const before = await countOf("JobReceived");
      const run = await cli([
        "measure-throughput",
        "--count",
        String(COUNT),
        "--prefix",
        `${PREFIX}C`,
        "--concurrency",
        "4",
        "--server",
        base,
        "--wait-seconds",
        String(WAIT_SECONDS),
      ]);
      const transcript = [run.child.transcript(), worker.ended() ? worker.transcript() : ""].join("\n");
      expect(run.exit.code, transcript).toBe(0);
      const lines = nonEmpty(run.child.stdout);
      console.log(lines.join("\n"));
      expect(lines[0]).toBe(`executions ${COUNT}`);
      expect(lines[4]).toMatch(/^bound (sender|engine) /);
      expect(lines[8]).toMatch(/ pending=0 refused=0$/);
      expect(await countOf("JobReceived")).toBe(before + COUNT);
      expect(await outcomesHeld()).toBe(before + COUNT);
    },
    TIMEOUT,
  );

  it("REQ-154: a job still pending at the deadline: the lines are printed, then OutcomesMissing, exit 1", async () => {
    // The worker stops (this test's own child), so nothing decides the next job.
    process.kill(worker.pid, "SIGKILL");
    await worker.exited;
    const before = await outcomesHeld();
    const run = await cli([
      "measure-throughput",
      "--count",
      "1",
      "--prefix",
      `${PREFIX}P`,
      "--server",
      base,
      "--wait-seconds",
      "1",
    ]);
    expect(run.exit.code, run.child.transcript()).toBe(1);
    expect(run.child.stderr).toEqual(["measure-throughput refused: OutcomesMissing"]);
    const lines = nonEmpty(run.child.stdout);
    expect(lines).toHaveLength(9);
    expect(lines[0]).toBe("executions 0");
    expect(lines[2]).toBe("executions-a-minute 0.00");
    expect(lines[4]).toBe("bound engine (posting took 0% of the window)");
    expect(lines[8]).toBe("outcomes accept=0 reject=0 handed-off=0 pending=1 refused=0");
    expect(await outcomesHeld()).toBe(before);
  }, 120_000);
});
