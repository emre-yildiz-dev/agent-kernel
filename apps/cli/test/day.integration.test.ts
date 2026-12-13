/**
 * The simulated week as processes (story 41): REQ-173, REQ-174, REQ-545, REQ-546, end to end. A fresh database is
 * bootstrapped in simulation by the bootstrap command as a process; the server and the worker are spawned by path
 * from their own test fixtures (never imported); `receipts` runs twice and `day` five times as processes against the
 * server, as the box runs them.
 *
 * A fresh simulation database sits on working day 0, the seed day; the first `day` runs it, so the week is days 0 to 4,
 * as the ticket's Verify runs `day` straight after the bootstrap.
 *
 * The assertions read the database directly (this test is not the simulation; it checks what the server stored) and
 * the settings export through the typed client, as the operator.
 */
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import type { SettingsLogExport } from "@kernel/domain/messages/out/exports/settingsLog";
import { verdictOf } from "@kernel/sim/finance/judge";
import { simPolicy } from "@kernel/sim/receipts/policy";
import { RightAnswerRow } from "@kernel/sim/scripted/rightAnswers";
import { type SimClient, signedIn } from "@kernel/sim/sender/client";
import { policyHashOf } from "@kernel/sim/sender/send";
import { type FreshDatabase, freshDatabase, runOn } from "@kernel/test-utils/freshDatabase";
import { Effect, Redacted, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { SqlClient } from "effect/sql/SqlClient";
import { type BunChild, killAll, spawnBun } from "./support/processes.js";

const PASSWORD = "day-cli-password-41";
const SECRET = "a-session-secret-of-at-least-32-chars!";
const CLI = "apps/cli/src/bin.ts";
const DAYS = 5;
/** One `day` run waits at most this long twice (outcomes, then the queue); the test allows both and a margin. */
const WAIT_SECONDS = 420;
const DAY_TIMEOUT = (2 * WAIT_SECONDS + 120) * 1000;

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

/** The environment of a CLI run: the database and the seed password, nothing inherited. */
const cliEnv = () => ({
  DATABASE_URL: database.url,
  SEED_USER_PASSWORD: PASSWORD,
  AUTH_ARGON2_MEMORY_COST: "8192",
  AUTH_ARGON2_TIME_COST: "1",
  TELEMETRY_EXPORT: "false",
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

const eventsOf = (type: string) =>
  query<{ readonly job_id: string | null; readonly payload: { readonly [key: string]: unknown } }>(
    `select job_id::text as job_id, payload from record.events where type = '${type}' order by position`,
  );

/** Runs `use` on the operator's signed-in client. */
const asOperator = <A, E>(use: (client: SimClient) => Effect.Effect<A, E>) =>
  Effect.runPromise(
    Effect.flatMap(signedIn(base, "mert.kaya", Redacted.make(PASSWORD)), (operator) => use(operator.client)).pipe(
      Effect.provide(FetchHttpClient.layer),
    ),
  );

const settingsLog = (): Promise<SettingsLogExport> => asOperator((client) => client.recordExport.settingsLog());

const DAY_LINE = /^day (\d+) drawn (\d+) verdicts (\d+)$/;

beforeAll(async () => {
  database = await freshDatabase("cli_day");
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
    CLUSTER_POLL_INTERVAL_MS: "100",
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

describe("just cli day, five times", () => {
  const workerTranscript = () => (worker?.ended() ? worker.transcript() : "");

  it("REQ-545: before any PolicyVersion the settings export has no policy key", async () => {
    const log = await settingsLog();
    expect(Object.hasOwn(log, "policy")).toBe(false);
  }, 60_000);

  it("REQ-545, REQ-546: two receipts runs store one version; the export carries number 1 and the sim policy's hash", async () => {
    for (const [prefix, line] of [
      ["R41A", "policy sent"],
      ["R41B", "policy unchanged"],
    ] as const) {
      const run = await cli([
        "receipts",
        "--count",
        "10",
        "--prefix",
        prefix,
        "--server",
        base,
        "--wait-seconds",
        "300",
      ]);
      expect(run.exit.code, run.child.transcript()).toBe(0);
      expect(run.child.stdout[0], run.child.transcript()).toBe(line);
    }
    expect(await eventsOf("PolicyVersionStored")).toHaveLength(1);
    const log = await settingsLog();
    expect(log.policy).toEqual({ number: { value: 1, label: "counted" }, hash: policyHashOf(simPolicy) });
  }, 900_000);

  it(
    "REQ-174: five runs each print their day with drawn === verdicts > 0",
    async () => {
      for (let expected = 0; expected < DAYS; expected++) {
        const run = await cli(["day", "--count", "12", "--server", base, "--wait-seconds", String(WAIT_SECONDS)]);
        const transcript = `${run.child.transcript()}\n${workerTranscript()}`;
        expect(run.exit.code, transcript).toBe(0);
        const lines = run.child.stdout.filter((line) => line.trim() !== "");
        expect(lines, transcript).toHaveLength(1);
        const match = DAY_LINE.exec(lines[0] ?? "");
        if (match === null) return expect.fail(transcript);
        const [, day, drawn, verdicts] = match.map(Number);
        expect(day, transcript).toBe(expected);
        expect(drawn, transcript).toBe(verdicts);
        expect(drawn, transcript).toBeGreaterThan(0);
      }
    },
    DAYS * DAY_TIMEOUT,
  );

  it("REQ-174: the kinds being earned were named once, by the operator, sorted and unique", async () => {
    const log = await settingsLog();
    const changes = log.changes.filter((change) => change.setting === "kindsBeingEarned" && change.who !== "bootstrap");
    expect(changes).toHaveLength(1);
    const value = changes[0]?.value as ReadonlyArray<string>;
    expect(value.length).toBeGreaterThan(0);
    expect(value).toEqual([...new Set(value)].sort());
  }, 60_000);

  it("REQ-546: the record holds exactly one PolicyVersionStored", async () => {
    expect(await eventsOf("PolicyVersionStored")).toHaveLength(1);
  }, 60_000);

  it("REQ-173, REQ-174: a QueueDrawn for each of the five days; every drawn item has one verdict, its right answer", async () => {
    const draws = await eventsOf("QueueDrawn");
    const days = draws.map((draw) => draw.payload.workingDay as number);
    for (let day = 0; day < DAYS; day++) expect(days).toContain(day);

    const verdicts = await eventsOf("VerdictReceived");
    const byJob = new Map<string, Array<(typeof verdicts)[number]>>();
    for (const verdict of verdicts) {
      const jobId = verdict.payload.jobId as string;
      byJob.set(jobId, [...(byJob.get(jobId) ?? []), verdict]);
    }
    const rights = await query<{ readonly job_id: string; readonly answer: unknown }>(
      `select e.job_id::text as job_id, r.answer
         from record.events e join sim.right_answers r on r.image_id = e.payload->'item'->>'imageId'
        where e.type = 'JobReceived'`,
    );
    const rightOf = new Map(rights.map((row) => [row.job_id, Schema.decodeUnknownSync(RightAnswerRow)(row.answer)]));

    let items = 0;
    for (const draw of draws) {
      for (const item of draw.payload.items as ReadonlyArray<{ readonly jobId: string }>) {
        items += 1;
        const judged = byJob.get(item.jobId) ?? [];
        expect(judged, item.jobId).toHaveLength(1);
        const row = rightOf.get(item.jobId);
        if (row === undefined) return expect.fail(`no right answer for ${item.jobId}`);
        const expected = verdictOf(row);
        expect(judged[0]?.payload.verdict).toBe(expected?.verdict);
        expect(judged[0]?.payload.form).toEqual(expected?.form);
        const form = judged[0]?.payload.form as {
          readonly band: string;
          readonly clause: string;
          readonly category: string;
        };
        expect(`${form.band}/${form.clause}/${form.category}`).toBe(row.kind);
      }
    }
    expect(items).toBeGreaterThan(0);
  }, 60_000);
});
