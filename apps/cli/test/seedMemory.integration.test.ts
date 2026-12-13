/**
 * The seed's review of precedent proposals as a process (story 108, REQ-654, REQ-655, REQ-656): a scaled seed whose
 * drill kind passes 20 marked receipts. Its prefix was chosen so that the 300 receipts of the kind hold 26 marked ones
 * (marking depends on the receipt number only); the gate then fails for too few judged acceptances, which the seed
 * reports after it has filled memory. The server and the worker are spawned by path from their test fixtures, as
 * `seed.integration.test.ts` does; the record is read by SQL here only.
 */
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { signedIn } from "@kernel/sim/sender/client";
import { type FreshDatabase, freshDatabase, runOn } from "@kernel/test-utils/freshDatabase";
import { Effect, Redacted } from "effect";
import { FetchHttpClient } from "effect/http";
import { SqlClient } from "effect/sql/SqlClient";
import { killAll, spawnBun } from "./support/processes.js";

const PASSWORD = "seed-memory-password-108";
const SECRET = "a-session-secret-of-at-least-32-chars!";
const CLI = "apps/cli/src/bin.ts";
const WAIT_SECONDS = 900;
const RUN_TIMEOUT = 4 * WAIT_SECONDS * 1000;
const DRILL_KIND = "1000-to-5000/4.4/fuel";
const CAPACITY = 20;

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

const start = async (database: FreshDatabase): Promise<string> => {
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

const query = <T extends object>(database: FreshDatabase, text: string) =>
  runOn(
    database.url,
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      return (yield* sql.unsafe(text)) as unknown as ReadonlyArray<T>;
    }),
  );

interface Payload {
  readonly subject: { readonly _tag: string };
  readonly reviewer: unknown;
  readonly approve: boolean;
  readonly kind: string;
}
const eventsOf = (database: FreshDatabase, type: string) =>
  query<{ readonly position: string; readonly payload: Payload }>(
    database,
    `select position::text as position, payload from record.events where type = '${type}' order by position`,
  );

describe("just cli seed fills memory (REQ-654, REQ-655, REQ-656)", () => {
  let database: FreshDatabase;
  let base: string;
  let run: Awaited<ReturnType<typeof cli>>;
  let transcript: string;

  beforeAll(async () => {
    database = await freshDatabase("cli_seed_memory");
    const boot = await cli(database, ["bootstrap", "--mode", "simulation", ...modelFlags]);
    if (boot.exit.code !== 0) throw new Error(`bootstrap failed\n${boot.child.transcript()}`);
    base = await start(database);
    run = await cli(database, [
      "seed",
      "--kind-count",
      "300",
      "--other-count",
      "0",
      "--kind-acceptable-percent",
      "100",
      "--seed",
      "52",
      "--prefix",
      "S108M715",
      "--server",
      base,
      "--wait-seconds",
      String(WAIT_SECONDS),
    ]);
    transcript = run.child.transcript();
  }, RUN_TIMEOUT);

  afterAll(async () => {
    await killAll();
    await database?.drop();
  }, 60_000);

  it("prints the memory line with one merge; the gate then refuses for too few judged acceptances", () => {
    const line = run.child.stdout.find((l) => l.startsWith("seed memory "));
    expect(line, transcript).toMatch(/^seed memory approved \d+ refused 1 pending \d+ merges 1$/);
    expect(run.child.stderr, transcript).toEqual(["seed refused: TooFewJudgedAcceptances"]);
  });

  it("REQ-654: every precedent review names the finance user; INV-12: each comes after the promotion request", async () => {
    const finance = await Effect.runPromise(
      signedIn(base, "zeynep.arslan", Redacted.make(PASSWORD)).pipe(Effect.provide(FetchHttpClient.layer)),
    );
    const reviews = (await eventsOf(database, "ReviewRecorded")).filter((r) => r.payload.subject._tag === "Precedent");
    expect(reviews.length, transcript).toBeGreaterThan(CAPACITY);
    for (const review of reviews) {
      expect(review.payload.reviewer).toEqual({ _tag: "User", userId: finance.session.userId });
    }
    const [requested] = await eventsOf(database, "PromotionRequested");
    if (requested === undefined) return expect.fail("no promotion was requested");
    for (const review of reviews) expect(BigInt(review.position)).toBeGreaterThan(BigInt(requested.position));
    expect(reviews.filter((r) => r.payload.approve === false)).toHaveLength(1);
  }, 60_000);

  it("REQ-656: one distillation of the drill's kind, committed; the kind stays below capacity", async () => {
    const started = await eventsOf(database, "DistillationStarted");
    expect(started.map((s) => s.payload.kind)).toEqual([DRILL_KIND]);
    const memory = await Effect.runPromise(
      Effect.gen(function* () {
        const operator = yield* signedIn(base, "mert.kaya", Redacted.make(PASSWORD));
        return yield* operator.client.recordExport.memory({ query: {} });
      }).pipe(Effect.provide(FetchHttpClient.layer)),
    );
    expect(memory.merges.map((m) => m.kind)).toEqual([DRILL_KIND]);
    expect(memory.pendingMerges).toEqual([]);
    // INV-11: the merge's review is finance's or the kernel rule's, never the distiller run that produced it.
    const finance = await Effect.runPromise(
      signedIn(base, "zeynep.arslan", Redacted.make(PASSWORD)).pipe(Effect.provide(FetchHttpClient.layer)),
    );
    const mergeReviews = (await eventsOf(database, "ReviewRecorded")).filter((r) => r.payload.subject._tag === "Merge");
    expect(mergeReviews).toHaveLength(1);
    expect([
      { _tag: "User", userId: finance.session.userId },
      { _tag: "Rule", rule: "replay-unchanged" },
    ]).toContainEqual(mergeReviews[0]?.payload.reviewer);
    expect(memory.merges[0]?.review.reviewer).toEqual(mergeReviews[0]?.payload.reviewer);
    const used = memory.capacity.find((c) => c.kind === DRILL_KIND)?.used.value ?? 0;
    expect(used).toBeGreaterThanOrEqual(2);
    expect(used).toBeLessThanOrEqual(CAPACITY - 1);
    // REQ-655: the last few proposals of the kind stay pending.
    expect(memory.proposals.filter((p) => p.kind === DRILL_KIND).length).toBeGreaterThanOrEqual(3);
    expect(memory.archive.filter((a) => a.kind === DRILL_KIND)).toHaveLength(CAPACITY);
  }, 60_000);

  it("the weak version pins the bootstrap's memory version (INV-12)", async () => {
    const [published] = await query<{ readonly pinned: string; readonly first: string }>(
      database,
      `select (select payload->'bundle'->>'memoryVersionId' from record.events where type = 'BundleVersionPublished'
                 order by position desc limit 1) as pinned,
              (select id::text from memory.versions order by number limit 1) as first`,
    );
    expect(published?.pinned).toBe(published?.first);
  }, 60_000);
});
