/**
 * The seed command as a process (story 52): REQ-204 and REQ-554 on a scaled-down seed whose only reject-deserving
 * receipt is the weak sub-kind's, REQ-205 on that receipt's replay, and REQ-555 on a live database and on a simulation
 * database at working day 3. Each database is fresh; the server and the worker are spawned by path from their own
 * test fixtures (never imported), as `day.integration.test.ts` does. The refused databases get a server and no worker,
 * so nothing but the seed could append to their record.
 *
 * The full-size seed (`just seed`, REQ-203) is not run here: it takes minutes. Its run is recorded in the story's plan.
 */
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { signedIn } from "@kernel/sim/sender/client";
import { type FreshDatabase, freshDatabase, runOn } from "@kernel/test-utils/freshDatabase";
import { Effect, Redacted } from "effect";
import { FetchHttpClient } from "effect/http";
import { SqlClient } from "effect/sql/SqlClient";
import { type BunChild, killAll, spawnBun } from "./support/processes.js";

const PASSWORD = "seed-cli-password-52";
const SECRET = "a-session-secret-of-at-least-32-chars!";
const CLI = "apps/cli/src/bin.ts";
/** Each wait of the scaled seed: the outcomes, the day's close (the catch-up ticks every 5 minutes), the replays. */
const WAIT_SECONDS = 900;
const SCALED_TIMEOUT = 3 * WAIT_SECONDS * 1000;

/** Model flags with scripted references and no error profile (model ids in tests only, AD-10). */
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

const freePort = (): number => {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = probe.port;
  probe.stop(true);
  return port;
};

const cliEnv = (database: FreshDatabase) => ({
  DATABASE_URL: database.url,
  SEED_USER_PASSWORD: PASSWORD,
  AUTH_ARGON2_MEMORY_COST: "8192",
  AUTH_ARGON2_TIME_COST: "1",
  TELEMETRY_EXPORT: "false",
});

const cli = async (database: FreshDatabase, args: ReadonlyArray<string>) => {
  const child = spawnBun(CLI, args, cliEnv(database));
  const exit = await child.exited;
  return { child, exit };
};

const bootstrap = async (database: FreshDatabase, mode: "simulation" | "live") => {
  const boot = await cli(database, ["bootstrap", "--mode", mode, ...modelFlags]);
  if (boot.exit.code !== 0) throw new Error(`bootstrap failed\n${boot.child.transcript()}`);
};

/** Starts the server (and the worker, when asked) on `database`; answers the server's origin. */
const start = async (database: FreshDatabase, withWorker: boolean): Promise<{ base: string; server: BunChild }> => {
  const port = freePort();
  const base = `http://127.0.0.1:${port}`;
  const server = spawnBun("apps/server/test/fixtures/server.ts", [], {
    DATABASE_URL: database.url,
    AUTH_SECRET: SECRET,
    PORT: String(port),
    TELEMETRY_EXPORT: "false",
    OTEL_ENDPOINT: "http://127.0.0.1:9",
    DB_POOL_SIZE: "4",
    CLUSTER_POOL_SIZE: "2",
  });
  if (withWorker) {
    spawnBun("apps/worker/test/fixtures/worker.ts", [], {
      DATABASE_URL: database.url,
      CLUSTER_POLL_INTERVAL_MS: "100",
      CLUSTER_POOL_SIZE: "4",
      TELEMETRY_EXPORT: "false",
      OTEL_ENDPOINT: "http://127.0.0.1:9",
    });
  }
  const deadline = Date.now() + 60_000;
  while (true) {
    if (server.ended()) throw new Error(`the server exited\n${server.transcript()}`);
    if (Date.now() > deadline) throw new Error(`the server did not answer\n${server.transcript()}`);
    const up = await fetch(`${base}/api/exports/session`).then(
      () => true,
      () => false,
    );
    if (up) return { base, server };
    await Bun.sleep(100);
  }
};

const query = <T extends object>(database: FreshDatabase, text: string) =>
  runOn(
    database.url,
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      return (yield* sql.unsafe(text)) as unknown as ReadonlyArray<T>;
    }),
  );

const eventCount = async (database: FreshDatabase) =>
  Number((await query<{ readonly n: string }>(database, "select count(*)::text as n from record.events"))[0]?.n);

const databases: Array<FreshDatabase> = [];
const fresh = async (label: string) => {
  const database = await freshDatabase(label);
  databases.push(database);
  return database;
};

afterAll(async () => {
  await killAll();
  for (const database of databases) await database.drop();
}, 60_000);

/**
 * The sub-kind's receipt is judged only if the mix's rejection third draws it. With seed 52 the golden set holds two
 * rejects, so the rejection pool is three jobs; the kind's 29 acceptances and the golden fuel acceptances give the
 * being-earned stratum at least 28 places, a mix of at least 7 and a rejection third of 3: every rejection is drawn,
 * whatever the draw's ranking. The test asserts the verdict too.
 */
describe("just cli seed, scaled down, one wrong acceptance (REQ-204, REQ-554, REQ-205)", () => {
  let database: FreshDatabase;
  let run: Awaited<ReturnType<typeof cli>>;

  beforeAll(async () => {
    database = await fresh("cli_seed_scaled");
    await bootstrap(database, "simulation");
    const { base } = await start(database, true);
    run = await cli(database, [
      "seed",
      "--kind-count",
      "30",
      "--other-count",
      "0",
      "--kind-acceptable-percent",
      "100",
      "--wrong-acceptances",
      "1",
      "--seed",
      "52",
      "--prefix",
      "S52W",
      "--server",
      base,
      "--wait-seconds",
      String(WAIT_SECONDS),
    ]);
  }, SCALED_TIMEOUT + 180_000);

  it("prints the composition: 30 receipts, all of the kind, 29 acceptable, one of the sub-kind, none acceptable", () => {
    expect(run.child.stdout[0], run.child.transcript()).toBe(
      "seed receipts 30 kind 30 acceptable 29 sub-kind 1 acceptable 0",
    );
  });

  it("REQ-204, REQ-554: exits 1 and names both reasons on stderr", () => {
    const transcript = run.child.transcript();
    expect(run.exit.code, transcript).toBe(1);
    expect(run.child.stderr, transcript).toContain("seed refused: WrongAcceptance");
    expect(run.child.stderr, transcript).toContain("seed refused: TooFewJudgedAcceptances");
    expect(
      run.child.stdout.some((line) => line.startsWith("seed judged acceptances")),
      transcript,
    ).toBe(false);
  });

  it("REQ-205: the sub-kind receipt was rejected, judged reject, and the weak version's replay accepts it", async () => {
    const [job] = await query<{ readonly job_id: string }>(
      database,
      `select e.job_id::text as job_id from record.events e
         join sim.right_answers r on r.image_id = e.payload->'item'->>'imageId'
        where e.type = 'JobReceived' and r.answer->>'subKind' = 'fuel-bonus-points'`,
    );
    if (job === undefined) return expect.fail("no job of the weak sub-kind");
    const of = (type: string) =>
      query<{ readonly payload: { readonly [key: string]: unknown } }>(
        database,
        `select payload from record.events where type = '${type}' and job_id = '${job.job_id}' order by position`,
      );
    expect((await of("DecisionIssued"))[0]?.payload.outcome).toBe("reject");
    expect((await of("VerdictReceived"))[0]?.payload.verdict).toBe("reject");

    const [weak] = await query<{ readonly id: string }>(
      database,
      `select payload->>'bundleVersionId' as id from record.events where type = 'PromotionRequested'`,
    );
    if (weak === undefined) return expect.fail("no promotion was requested");
    const replays = await query<{ readonly result: string }>(
      database,
      `select payload->>'result' as result from record.events where type = 'ReplayEnded'
          and payload->>'bundleVersionId' = '${weak.id}' and payload->>'jobId' = '${job.job_id}'`,
    );
    expect(replays.map((row) => row.result)).toEqual(["accept"]);
  }, 60_000);

  it("never signs: no PromotionSigned", async () => {
    expect(await query(database, "select 1 from record.events where type = 'PromotionSigned'")).toHaveLength(0);
  }, 60_000);
});

describe("just cli seed on an unfit database (REQ-555)", () => {
  it("refuses a live database with NotSimulation and appends nothing", async () => {
    const database = await fresh("cli_seed_live");
    await bootstrap(database, "live");
    const { base } = await start(database, false);
    const before = await eventCount(database);
    const run = await cli(database, ["seed", "--server", base, "--wait-seconds", "30"]);
    expect(run.exit.code, run.child.transcript()).toBe(1);
    expect(run.child.stderr, run.child.transcript()).toEqual(["seed refused: NotSimulation"]);
    expect(await eventCount(database)).toBe(before);
  }, 180_000);

  it("refuses a simulation database at working day 3 with NotWorkingDayZero and appends nothing", async () => {
    const database = await fresh("cli_seed_day3");
    await bootstrap(database, "simulation");
    const { base } = await start(database, false);
    await Effect.runPromise(
      Effect.gen(function* () {
        const operator = yield* signedIn(base, "mert.kaya", Redacted.make(PASSWORD));
        for (let i = 0; i < 3; i++) {
          yield* operator.client.inbox.operatorChange({
            payload: { _tag: "AdvanceWorkingDay", why: "The test moves the simulation past its seed day." },
          });
        }
        const again = yield* signedIn(base, "mert.kaya", Redacted.make(PASSWORD));
        expect(again.session.workingDay).toBe(3);
      }).pipe(Effect.provide(FetchHttpClient.layer)),
    );
    const before = await eventCount(database);
    const run = await cli(database, ["seed", "--server", base, "--wait-seconds", "30"]);
    expect(run.exit.code, run.child.transcript()).toBe(1);
    expect(run.child.stderr, run.child.transcript()).toEqual(["seed refused: NotWorkingDayZero"]);
    expect(await eventCount(database)).toBe(before);
  }, 180_000);
});
