/**
 * The receipts command as a process (story 72): REQ-280, REQ-349, REQ-156, REQ-156b, REQ-537 and story 91's prefix
 * note, end to end. A fresh database is bootstrapped in simulation by the bootstrap command as a process; the server
 * and the worker are spawned by path from their own test fixtures (never imported); then `receipts` runs as a process
 * against the server, as the box runs it.
 *
 * The assertions read the database directly (this test is not the simulation; it checks what the server stored) and
 * the settings export through the typed client, as the operator.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { simPolicy } from "@kernel/sim/receipts/policy";
import { signedIn } from "@kernel/sim/sender/client";
import { type FreshDatabase, freshDatabase, runOn } from "@kernel/test-utils/freshDatabase";
import { Effect, Redacted } from "effect";
import { FetchHttpClient } from "effect/http";
import { SqlClient } from "effect/sql/SqlClient";
import { type BunChild, killAll, spawnBun } from "./support/processes.js";

const TIMEOUT = 600_000;
const PASSWORD = "receipts-cli-password-72";
const SECRET = "a-session-secret-of-at-least-32-chars!";
const CLI = "apps/cli/src/bin.ts";
const COUNT = 100;
const PREFIX = "R72";
/** The outcomes may take a while on a loaded machine; the command waits this long, then prints `pending`. */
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
  query<{ readonly position: string; readonly payload: { readonly [key: string]: unknown } }>(
    `select position::text as position, payload from record.events where type = '${type}' order by position`,
  );

/** The settings export, read through the typed client as the operator. */
const settingsLog = () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const operator = yield* signedIn(base, "mert.kaya", Redacted.make(PASSWORD));
      const log = yield* operator.client.recordExport.settingsLog();
      return { log, operator: operator.session };
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  );

const OUTCOME_LINE = new RegExp(String.raw`^${PREFIX}-\d{6} [0-9a-f-]{36} (accept|reject|handed-off|pending)$`);

beforeAll(async () => {
  database = await freshDatabase("cli_receipts");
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

describe("just cli receipts", () => {
  let first: Awaited<ReturnType<typeof cli>>;
  const transcript = () => [first?.child.transcript(), worker?.ended() ? worker.transcript() : ""].join("\n");

  beforeAll(async () => {
    first = await cli([
      "receipts",
      "--count",
      String(COUNT),
      "--seed",
      "72",
      "--prefix",
      PREFIX,
      "--server",
      base,
      "--wait-seconds",
      String(WAIT_SECONDS),
    ]);
  }, TIMEOUT);

  it("REQ-349: prints the policy line, 100 outcome lines, every job accepted, then the golden line", () => {
    expect(first.exit.code, transcript()).toBe(0);
    const lines = first.child.stdout.filter((line) => line.trim() !== "");
    expect(lines, transcript()).toHaveLength(COUNT + 2);
    // Story 41 (REQ-546): the policy line comes first.
    expect(lines[0]).toBe("policy sent");
    for (const line of lines.slice(1, COUNT + 1)) expect(line, transcript()).toMatch(OUTCOME_LINE);
    expect(lines[COUNT + 1]).toBe("golden loaded 30");
    // The worker decided at least some of them within the wait, so REQ-280's clause check below is not vacuous.
    expect(lines.filter((line) => / (accept|reject)$/.test(line)).length, transcript()).toBeGreaterThan(0);
  });

  it("REQ-349, INV-25: the database holds the 100 + 30 images, each under the SHA-256 of its bytes", async () => {
    const images = await query<{ readonly id: string; readonly hash: string }>(
      `select id, encode(sha256(bytes), 'hex') as hash from record.images`,
    );
    expect(images).toHaveLength(COUNT + 30);
    for (const image of images) expect(image.id).toBe(image.hash);
    const jobs = await eventsOf("JobReceived");
    expect(jobs).toHaveLength(COUNT + 30);
    const stored = new Set(images.map((image) => image.id));
    for (const job of jobs) expect(stored.has((job.payload.item as { imageId: string }).imageId)).toBe(true);
  }, 60_000);

  it("REQ-280: one PolicyVersionStored precedes the first JobReceived, every job carries it, decisions cite its clauses", async () => {
    const policies = await eventsOf("PolicyVersionStored");
    expect(policies).toHaveLength(1);
    const [policy] = policies;
    expect(policy?.payload.policy).toEqual(simPolicy);
    const jobs = await eventsOf("JobReceived");
    expect(Number(policy?.position)).toBeLessThan(Number(jobs[0]?.position));
    for (const job of jobs) expect(job.payload.policyVersionId).toBe(policy?.payload.policyVersionId);

    const clauses = simPolicy.clauses.map((clause) => clause.id);
    const decisions = await eventsOf("DecisionIssued");
    const byRun = decisions.filter((d) => (d.payload.by as { _tag: string })._tag === "Run");
    expect(byRun.length).toBeGreaterThan(0);
    for (const decision of byRun) {
      const cited = /Clause (\d+\.\d+)/i.exec(String(decision.payload.reason))?.[1];
      expect(clauses, String(decision.payload.reason)).toContain(cited);
    }
  }, 60_000);

  it("REQ-156, REQ-537: goldenSet holds 30 entries, five of each of six kinds, each with its right answer; one change by mert.kaya", async () => {
    const { log, operator } = await settingsLog();
    const value = log.current.find((setting) => setting.setting === "goldenSet")?.value as ReadonlyArray<{
      readonly jobId: string;
      readonly kind: string;
      readonly answer: string;
    }>;
    expect(value).toHaveLength(30);
    const byKind = new Map<string, number>();
    for (const entry of value) byKind.set(entry.kind, (byKind.get(entry.kind) ?? 0) + 1);
    expect(byKind.size).toBe(6);
    expect([...byKind.values()]).toEqual([5, 5, 5, 5, 5, 5]);

    // Each entry's answer is the right outcome the simulation stored for that job's image.
    const rights = await query<{ readonly job_id: string; readonly kind: string; readonly outcome: string }>(
      `select e.job_id::text as job_id, r.kind, r.answer->'answers'->'decide'->'right'->>'outcome' as outcome
         from record.events e join sim.right_answers r on r.image_id = e.payload->'item'->>'imageId'
        where e.type = 'JobReceived'`,
    );
    const rightOf = new Map(rights.map((row) => [row.job_id, row]));
    for (const entry of value) {
      expect(Object.keys(entry).sort()).toEqual(["answer", "jobId", "kind"]);
      expect(["accept", "reject"]).toContain(entry.answer);
      expect(entry.answer).toBe(rightOf.get(entry.jobId)?.outcome);
      expect(entry.kind).toBe(rightOf.get(entry.jobId)?.kind);
    }

    const changes = log.changes.filter((change) => change.setting === "goldenSet" && change.who !== "bootstrap");
    expect(changes).toHaveLength(1);
    expect(changes[0]?.who).toBe(operator.userId);
    expect(changes[0]?.state).toBe("applied");
  }, 60_000);

  it("REQ-537: a Propose of goldenSet whose answer is not one of the pack's outcomes is refused as ValueRefused", async () => {
    const { log } = await settingsLog();
    const golden = log.current.find((setting) => setting.setting === "goldenSet")?.value as
      | ReadonlyArray<{ readonly jobId: string; readonly kind: string }>
      | undefined;
    const entry = golden?.[0];
    const refusal = await Effect.runPromise(
      Effect.gen(function* () {
        const operator = yield* signedIn(base, "mert.kaya", Redacted.make(PASSWORD));
        return yield* Effect.flip(
          operator.client.inbox.operatorChange({
            payload: {
              _tag: "Propose",
              setting: "goldenSet",
              value: [{ jobId: entry?.jobId ?? "", kind: entry?.kind ?? "", answer: "maybe" }],
              why: "A golden entry with an answer outside the outcome set.",
            },
          }),
        );
      }).pipe(Effect.provide(FetchHttpClient.layer)),
    );
    expect((refusal as { readonly _tag: string })._tag).toBe("ValueRefused");
    const after = await settingsLog();
    expect(after.log.current.find((setting) => setting.setting === "goldenSet")?.value).toHaveLength(30);
  }, 60_000);

  it("REQ-156b: a second run sends no golden job and no Propose, and says skipped", async () => {
    const before = (await eventsOf("JobReceived")).length;
    const second = await cli([
      "receipts",
      "--count",
      "2",
      "--prefix",
      `${PREFIX}B`,
      "--server",
      base,
      "--wait-seconds",
      "1",
    ]);
    expect(second.exit.code, second.child.transcript()).toBe(0);
    const lines = second.child.stdout.filter((line) => line.trim() !== "");
    expect(lines).toHaveLength(4);
    // Story 41 (REQ-546): the same policy is not sent again.
    expect(lines[0]).toBe("policy unchanged");
    expect(lines[3]).toBe("golden skipped 30");
    expect(await eventsOf("JobReceived")).toHaveLength(before + 2);
    const { log } = await settingsLog();
    expect(log.changes.filter((change) => change.setting === "goldenSet" && change.who !== "bootstrap")).toHaveLength(
      1,
    );
  }, 120_000);

  it("--image-out: writes one receipt's PNG and its right-answer row, and sends nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "receipts-image-out-"));
    try {
      const file = join(dir, "receipt.png");
      const before = (await eventsOf("JobReceived")).length;
      const run = await cli(["receipts", "--image-out", file, "--prefix", `${PREFIX}IMG`, "--server", base]);
      expect(run.exit.code, run.child.transcript()).toBe(0);
      const bytes = readFileSync(file);
      expect([...bytes.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
      const [line] = run.child.stdout;
      expect(line).toMatch(new RegExp(`^${PREFIX}IMG-000001 [0-9a-f]{64} `));
      const rows = await query<{ readonly image_id: string }>(
        `select image_id from sim.right_answers where answer->>'receiptNumber' = '${PREFIX}IMG-000001'`,
      );
      expect(rows.map((row) => row.image_id)).toEqual([line?.split(" ")[1]]);
      expect(await eventsOf("JobReceived")).toHaveLength(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it.each([["A".repeat(44)], ["r72"]])(
    "story 91's note: the prefix %j is refused before anything is generated or sent",
    async (prefix) => {
      const before = (await eventsOf("JobReceived")).length;
      const run = await cli(["receipts", "--prefix", prefix, "--server", base]);
      expect(run.exit.code, run.child.transcript()).toBe(1);
      expect(run.child.stderr).toContain("receipts refused: PrefixRefused");
      expect(run.child.stdout.filter((line) => line.trim() !== "")).toEqual([]);
      expect(await eventsOf("JobReceived")).toHaveLength(before);
    },
    60_000,
  );
});
