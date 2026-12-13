/**
 * The measure-seconds command as a process (story 65): REQ-153 end to end. A fresh database is bootstrapped in
 * simulation by the bootstrap command as a process; the server and the worker are spawned by path from their own test
 * fixtures (never imported); `measure-throughput --count 2` makes two decided jobs; then `measure-seconds` runs as a
 * process against the server.
 *
 * The command reads over HTTP only. The expected values are read here from the database directly: the job order by
 * the record's `position`, and the seconds from `recorded_at`.
 */
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { type FreshDatabase, freshDatabase, runOn } from "@kernel/test-utils/freshDatabase";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { type BunChild, killAll, spawnBun } from "./support/processes.js";

const TIMEOUT = 600_000;
const PASSWORD = "measure-seconds-password-65";
const SECRET = "a-session-secret-of-at-least-32-chars!";
const CLI = "apps/cli/src/bin.ts";
const PREFIX = "TS65";
const POLL_MS = "100";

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

/**
 * The environment of a CLI run: the database, the seed password (none for `null`) and the worker's poll interval,
 * nothing inherited.
 */
const cliEnv = (password: string | null = PASSWORD): Record<string, string> => ({
  DATABASE_URL: database.url,
  ...(password === null ? {} : { SEED_USER_PASSWORD: password }),
  AUTH_ARGON2_MEMORY_COST: "8192",
  AUTH_ARGON2_TIME_COST: "1",
  TELEMETRY_EXPORT: "false",
  CLUSTER_POLL_INTERVAL_MS: POLL_MS,
});

/** Runs the CLI with `args` to its end. */
const cli = async (args: ReadonlyArray<string>, env: Record<string, string> = cliEnv()) => {
  const child = spawnBun(CLI, args, env);
  const exit = await child.exited;
  return { child, exit };
};

/** `measure-seconds` against the test's server. */
const measure = (args: ReadonlyArray<string>, env?: Record<string, string>) =>
  cli(["measure-seconds", "--server", base, ...args], env);

const query = <T extends object>(text: string) =>
  runOn(
    database.url,
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      return (yield* sql.unsafe(text)) as unknown as ReadonlyArray<T>;
    }),
  );

/** The jobs in record order, oldest first, by their `JobReceived`'s position. */
const jobsInOrder = async () =>
  (
    await query<{ readonly job_id: string }>(
      `select job_id::text as job_id from record.events where type = 'JobReceived' order by position`,
    )
  ).map((row) => row.job_id);

/** The job's seconds from `JobReceived` to `DecisionIssued`, from the record's `recorded_at`, three decimals. */
const recordedSeconds = async (jobId: string) => {
  const rows = await query<{ readonly type: string; readonly ms: string }>(
    `select type, (extract(epoch from recorded_at) * 1000)::bigint::text as ms from record.events
      where job_id = '${jobId}' and type in ('JobReceived', 'DecisionIssued')`,
  );
  const ms = (type: string) => Number(rows.find((row) => row.type === type)?.ms);
  return ((ms("DecisionIssued") - ms("JobReceived")) / 1000).toFixed(3);
};

const decisionsOf = async (jobId: string) =>
  (await query<{ readonly type: string }>(`select type from record.events where job_id = '${jobId}'`)).map(
    (row) => row.type,
  );

const nonEmpty = (lines: ReadonlyArray<string>) => lines.filter((line) => line.trim() !== "");

/** Asserts a refusal: exit 1, the one stderr line, nothing on stdout. */
const expectRefused = (run: Awaited<ReturnType<typeof cli>>, line: string) => {
  expect(run.exit.code, run.child.transcript()).toBe(1);
  expect(run.child.stderr, run.child.transcript()).toEqual([line]);
  expect(nonEmpty(run.child.stdout)).toEqual([]);
};

let first = "";
let second = "";

beforeAll(async () => {
  database = await freshDatabase("cli_measure_seconds");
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

describe("just cli measure-seconds", () => {
  it("REQ-153: with no job decided yet, the default is refused with NoDecidedJob", async () => {
    expectRefused(await measure([]), "measure-seconds refused: NoDecidedJob");
  }, 60_000);

  it.each([
    [["--count", "2"]],
    [["--job", "not-a-uuid"]],
    [["--job", "3b241101-e2bb-4255-8caf-4136c566a962"]],
    [["--operator"]],
    [["word"]],
  ])(
    "REQ-153: %j is refused with ArgumentsRefused",
    async (args) => {
      expectRefused(await measure(args), "measure-seconds refused: ArgumentsRefused");
    },
    60_000,
  );

  it("INV-17: the shared default password is refused with PasswordMissing before any request", async () => {
    expectRefused(await measure([], cliEnv(null)), "measure-seconds refused: PasswordMissing");
  }, 60_000);

  it(
    "REQ-153: two decided jobs; the default measures the job received last, as the record stamps it",
    async () => {
      const load = await cli([
        "measure-throughput",
        "--count",
        "2",
        "--prefix",
        PREFIX,
        "--server",
        base,
        "--wait-seconds",
        "300",
      ]);
      const transcript = [load.child.transcript(), worker.ended() ? worker.transcript() : ""].join("\n");
      expect(load.exit.code, transcript).toBe(0);
      const jobs = await jobsInOrder();
      expect(jobs).toHaveLength(2);
      [first = "", second = ""] = jobs;
      for (const jobId of jobs) expect(await decisionsOf(jobId)).toContain("DecisionIssued");

      const run = await measure([]);
      expect(run.exit.code, run.child.transcript()).toBe(0);
      expect(run.child.stderr).toEqual([]);
      const lines = nonEmpty(run.child.stdout);
      console.log(lines.join("\n"));
      expect(lines).toEqual([`seconds-to-decision ${await recordedSeconds(second)} (measured) job ${second}`]);
      expect(lines[0]).toMatch(/^seconds-to-decision \d+\.\d{3} \(measured\) job [0-9a-f-]{36}$/);
    },
    TIMEOUT,
  );

  it("REQ-153: --job names the first job", async () => {
    const run = await measure(["--job", first]);
    expect(run.exit.code, run.child.transcript()).toBe(0);
    expect(run.child.stderr).toEqual([]);
    expect(nonEmpty(run.child.stdout)).toEqual([
      `seconds-to-decision ${await recordedSeconds(first)} (measured) job ${first}`,
    ]);
  }, 60_000);

  it("REQ-153: an unknown job is refused with NotVisible", async () => {
    expectRefused(await measure([`--job=${Bun.randomUUIDv7()}`]), "measure-seconds refused: NotVisible");
  }, 60_000);

  it("INV-17: a wrong password is refused with SignInFailed, and the password is never printed", async () => {
    const wrong = "a-wrong-password-for-story-65";
    const run = await measure([], cliEnv(wrong));
    expectRefused(run, "measure-seconds refused: SignInFailed");
    expect(run.child.transcript()).not.toContain(wrong);
  }, 60_000);

  it("INV-17: an employee is refused with NotOperator", async () => {
    const run = await measure(["--operator", "ayse.demir"]);
    expectRefused(run, "measure-seconds refused: NotOperator");
    expect(run.child.transcript()).not.toContain(PASSWORD);
  }, 60_000);

  it("REQ-153: a job with no outcome yet is refused with NoDecisionYet; the default still picks the decided one", async () => {
    // The worker stops (this test's own child), so nothing decides the next job.
    process.kill(worker.pid, "SIGKILL");
    await worker.exited;
    const load = await cli([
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
    expect(load.exit.code, load.child.transcript()).toBe(1);
    expect(load.child.stderr).toEqual(["measure-throughput refused: OutcomesMissing"]);
    const jobs = await jobsInOrder();
    expect(jobs).toHaveLength(3);
    const open = jobs[2] ?? "";
    expect(await decisionsOf(open)).not.toContain("DecisionIssued");

    expectRefused(
      await measure(["--job", open]),
      `measure-seconds refused: NoDecisionYet (job ${open} has no DecisionIssued yet)`,
    );
    const run = await measure([]);
    expect(run.exit.code, run.child.transcript()).toBe(0);
    expect(nonEmpty(run.child.stdout)).toEqual([
      `seconds-to-decision ${await recordedSeconds(second)} (measured) job ${second}`,
    ]);
  }, 120_000);
});
