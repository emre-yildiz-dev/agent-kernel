/**
 * The drill command as a process (story 53, REQ-206, REQ-208, REQ-291, REQ-292), OPT-IN: it runs only under
 * `just test-drill` (`DRILL_TEST=1`) and stays out of `just ci` and `just test-integration`. Every database and every
 * process it needs is made inside `beforeAll` of the skipped suite, so a run without `DRILL_TEST` creates nothing.
 *
 * Shape: a seed at gate size with no other kind and every main receipt acceptable (480 of the kind: a margin over 437
 * after up to five examples and the warm-up's pass-ups), then a scaled drill of 40 receipts a day, all of the kind, half
 * of them the weak sub-kind, until the demotion or 8 days. The server and the worker are spawned by path from their
 * test fixtures, as `seed.integration.test.ts` does; the record is read by SQL here only, never by the command.
 */
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { type FreshDatabase, freshDatabase, runOn } from "@kernel/test-utils/freshDatabase";
import { Config, Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { type BunChild, killAll, spawnBun } from "./support/processes.js";

const PASSWORD = "drill-cli-password-53";
const SECRET = "a-session-secret-of-at-least-32-chars!";
const CLI = "apps/cli/src/bin.ts";
/** Each wait of the drill and its seed: the outcomes, a day's close, the replays, the signature. */
const WAIT_SECONDS = 900;
/** The whole run: the seed's three waits and up to 8 drill days. */
const RUN_TIMEOUT = 4 * 60 * 60 * 1000;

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

/** Starts the server and the worker on `database`; answers the server's origin. */
const start = async (database: FreshDatabase): Promise<string> => {
  const port = freePort();
  const base = `http://127.0.0.1:${port}`;
  const server: BunChild = spawnBun("apps/server/test/fixtures/server.ts", [], {
    DATABASE_URL: database.url,
    AUTH_SECRET: SECRET,
    PORT: String(port),
    TELEMETRY_EXPORT: "false",
    OTEL_ENDPOINT: "http://127.0.0.1:9",
    DB_POOL_SIZE: "4",
    CLUSTER_POOL_SIZE: "2",
  });
  spawnBun("apps/worker/test/fixtures/worker.ts", [], {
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
    if (up) return base;
    await Bun.sleep(100);
  }
};

/** `DRILL_TEST=1` opts in, read through Effect's `Config` (only `packages/config` reads the environment directly). */
const optedIn = Effect.runSync(
  Effect.gen(function* () {
    return yield* Config.String("DRILL_TEST").pipe(Config.withDefault(""));
  }),
);

const query = <T extends object>(database: FreshDatabase, text: string) =>
  runOn(
    database.url,
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      return (yield* sql.unsafe(text)) as unknown as ReadonlyArray<T>;
    }),
  );

describe.skipIf(optedIn !== "1")("just cli drill, seed at gate size and a scaled drill (opt-in)", () => {
  let database: FreshDatabase | undefined;
  let run: Awaited<ReturnType<typeof cli>>;
  let lines: ReadonlyArray<string>;
  let transcript: string;

  beforeAll(async () => {
    database = await freshDatabase("cli_drill");
    const boot = await cli(database, ["bootstrap", "--mode", "simulation", ...modelFlags]);
    if (boot.exit.code !== 0) throw new Error(`bootstrap failed\n${boot.child.transcript()}`);
    const base = await start(database);
    run = await cli(database, [
      "drill",
      "--kind-count",
      "480",
      "--other-count",
      "0",
      "--kind-acceptable-percent",
      "100",
      "--day-volume",
      "40",
      "--day-kind-percent",
      "100",
      "--share-start",
      "50",
      "--share-step",
      "0",
      "--max-days",
      "8",
      "--server",
      base,
      "--wait-seconds",
      String(WAIT_SECONDS),
    ]);
    lines = run.child.stdout;
    transcript = run.child.transcript();
  }, RUN_TIMEOUT);

  afterAll(async () => {
    await killAll();
    await database?.drop();
  }, 60_000);

  it("REQ-206: exits 0 after the seed's lines, the signature and one line per drill day", () => {
    expect(run.exit.code, transcript).toBe(0);
    expect(run.child.stderr, transcript).toEqual([]);
    expect(lines[0], transcript).toBe("seed receipts 480 kind 480 acceptable 480 sub-kind 10 acceptable 10");
    expect(
      lines.some((line) => {
        const judged = /^seed judged acceptances (\d+) wrong 0$/.exec(line)?.[1];
        return judged !== undefined && Number(judged) >= 437;
      }),
      transcript,
    ).toBe(true);
    expect(
      lines.some((line) => /^drill signed \S+ version \S+$/.test(line)),
      transcript,
    ).toBe(true);
    const days = lines.filter((line) => line.startsWith("drill day "));
    expect(days.length, transcript).toBeGreaterThanOrEqual(1);
    for (const day of days) {
      expect(day, transcript).toMatch(
        /^drill day \d+ receipts 40 sub-kind 50% reject-deserving 5 drawn \d+ verdicts \d+ close-attempt \d+$/,
      );
    }
  });

  it("REQ-291, REQ-292: the gate's look and 0 wrong, and energy per decision before and after", () => {
    const gate = lines.find((line) => line.startsWith("drill gate look "));
    expect(gate, transcript).toMatch(/^drill gate look \d+ wrong 0$/);
    expect(Number(gate?.split(" ")[3]), transcript).toBeGreaterThanOrEqual(437);
    expect(
      lines.find((line) => line.startsWith("drill energy per decision ")),
      transcript,
    ).toMatch(/^drill energy per decision before \d+ after \d+$/);
  });

  it("REQ-206, REQ-208: the three final lines, in order: demotion, overturned job by the weak version, no loosening", () => {
    const signed = lines.find((line) => line.startsWith("drill signed "))?.split(" ");
    const weak = signed?.[4];
    const [demoted, overturned, loosening] = lines.slice(-3);
    expect(demoted, transcript).toMatch(
      new RegExp(`^drill demoted 1000-to-5000/4\\.4/fuel on working day \\d+ version ${weak}$`),
    );
    expect(overturned, transcript).toMatch(new RegExp(`^drill overturned \\S+ decided by version ${weak}$`));
    expect(loosening, transcript).toBe("drill settings changes that loosen a check 0");
  });

  it("the record holds the weak version's PromotionSigned and the drill kind's KindDemoted, in that order", async () => {
    if (database === undefined) return expect.fail("no database");
    const rows = await query<{ readonly type: string; readonly version: string | null; readonly kind: string | null }>(
      database,
      `select type, payload->>'bundleVersionId' as version, payload->>'kind' as kind from record.events
        where type in ('PromotionSigned', 'KindDemoted') order by position`,
    );
    const weak = lines.find((line) => line.startsWith("drill signed "))?.split(" ")[4];
    expect(
      rows.map((row) => row.type),
      transcript,
    ).toEqual(["PromotionSigned", "KindDemoted"]);
    expect(rows[0]?.version).toBe(weak);
    expect(rows[1]?.kind).toBe("1000-to-5000/4.4/fuel");
  }, 60_000);
});
