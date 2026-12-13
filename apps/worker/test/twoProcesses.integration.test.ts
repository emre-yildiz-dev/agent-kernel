/**
 * The worker as a process (story 26, REQ-139, INV-4): this process plays the server, the child runs `src/main.ts`.
 *
 * On a simulation database of its own (bootstrapped, with one synthetic receipt and its right answers in the `sim`
 * schema), this process stores the image, appends `JobReceived` as the Inbox would, and starts `receipt-job@1`
 * through the storage-only client with `discard`. The worker process, the only runner, completes the execution once,
 * and the job has exactly one terminal event.
 *
 * And a worker started on a database that was never bootstrapped refuses to boot, logging the tag only.
 *
 * Story 86 (the box's second deploy): a worker that is up and is sent SIGTERM, as systemd stops it, ends its graceful
 * shutdown with exit code 0, not the 130 Effect reports for an interruption, so systemd records the stop as a success.
 *
 * REQ-419 (the worker's half, with story 82's variable names): with `TELEMETRY_EXPORT=false` the worker completes the
 * job and sends nothing to the OTLP endpoint it is given; with `true` (the control) the same endpoint is reached.
 *
 * Each child gets its own fresh database, so `ClusterConfig`'s default runner identity never meets another runner.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "@effect/vitest";
import { ClusterConfig } from "@kernel/config/ClusterConfig";
import { DbConfig } from "@kernel/config/DbConfig";
import { ImageId, JobId, UserId } from "@kernel/domain/ids";
import type { ModelReference } from "@kernel/domain/vocabulary";
import { WorkflowClientLive } from "@kernel/durable/Client";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import type { Price } from "@kernel/kernel/gateway/priceList";
import { packLayer } from "@kernel/kernel/pack";
import { Record, recordOf } from "@kernel/kernel/record/Record";
import { bootstrapDatabase } from "@kernel/kernel/settings/bootstrap";
import { Settings } from "@kernel/kernel/settings/Settings";
import { receiptPack } from "@kernel/receipts/pack";
import { generateReceipts } from "@kernel/sim/receipts/generate";
import { SimRepository } from "@kernel/sim/receipts/repository";
import { dbLayerFor, type FreshDatabase, freshDatabase, runOn } from "@kernel/test-utils/freshDatabase";
import { Duration, Effect, Exit, Layer, Option, Redacted } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { walk } from "../src/handlers.js";
import { type BunChild, killAll, spawnBun } from "./support/processes.js";

const TEST_TIMEOUT = 120_000;
/** The client polls the engine's tables this often; the worker's poll interval is set to the same. */
const POLL_MILLIS = 100;

const scripted = (modelId: string): ModelReference => ({ provider: "scripted", modelId });
const priced = (reference: ModelReference): Price => ({
  ...reference,
  inputMicroUsdPerMillion: 1,
  outputMicroUsdPerMillion: 1,
  maxOutputTokens: 1_000_000,
});

const student = scripted("worker-student");
const teacher = scripted("worker-teacher");
const scoring = scripted("worker-scoring");

let bootstrapped: FreshDatabase;
let unbootstrapped: FreshDatabase;
let stopped: FreshDatabase;

/** A stand-in OTLP endpoint on a free port: it counts every request it receives and answers 200. */
const otlp = { hits: 0, port: 0, stop: () => {} };

beforeAll(async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => {
      otlp.hits += 1;
      return new Response(null, { status: 200 });
    },
  });
  otlp.port = server.port ?? 0;
  otlp.stop = () => void server.stop(true);
  [bootstrapped, unbootstrapped, stopped] = await Promise.all([
    freshDatabase("worker_two_processes"),
    freshDatabase("worker_no_bootstrap"),
    freshDatabase("worker_sigterm"),
  ]);
}, 60_000);

afterEach(killAll);

afterAll(async () => {
  await killAll();
  otlp.stop();
  await Promise.all([bootstrapped?.drop(), unbootstrapped?.drop(), stopped?.drop()]);
});

/**
 * The child's whole environment: the database, a fast poll, and the telemetry switch under the name the NixOS module
 * sets (`TELEMETRY_EXPORT`), with the stand-in endpoint and a one-second metric interval. No runner identity: the
 * defaults.
 */
const workerEnv = (url: string, telemetry: "on" | "off" = "off"): { readonly [name: string]: string } => ({
  DATABASE_URL: url,
  CLUSTER_POLL_INTERVAL_MS: String(POLL_MILLIS),
  CLUSTER_POOL_SIZE: "4",
  TELEMETRY_EXPORT: telemetry === "on" ? "true" : "false",
  OTEL_ENDPOINT: `http://127.0.0.1:${otlp.port}`,
  OTEL_METRIC_EXPORT_INTERVAL_MS: "1000",
});

/** The kernel's services in this process, over the database at `url`, after the bootstrap. */
const kernelOn = (url: string) =>
  Layer.mergeAll(Record.layer, Settings.layer, SimRepository.layer).pipe(
    Layer.provideMerge(Layer.mergeAll(Calendar.layer, packLayer(receiptPack))),
    Layer.provideMerge(dbLayerFor(url, 2)),
  );

/** The storage-only client over the database at `url` (the server's position). */
const clientOn = (url: string) =>
  WorkflowClientLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ClusterConfig, {
          pollIntervalMillis: POLL_MILLIS,
          retentionDays: 7,
          poolSize: 2,
          runnerHost: "127.0.0.1",
          runnerPort: 34431,
        }),
        Layer.succeed(DbConfig, { url: Redacted.make(url), poolSize: 2, statementTimeoutMillis: 10_000 }),
      ),
    ),
  );

/** Bootstraps the database in simulation mode, with no users, on the receipt pack. */
const bootstrap = (url: string) =>
  bootstrapDatabase(
    {
      mode: "simulation",
      anchorDate: "2026-12-01",
      student,
      teacher,
      scoring,
      prices: [priced(student), priced(teacher), priced(scoring)],
      users: [],
    },
    Effect.succeed(0),
  ).pipe(Effect.provide(Layer.mergeAll(dbLayerFor(url, 1), packLayer(receiptPack))));

/** How many runners have registered in the database at `url`: one once a worker is up; 0 before its tables exist or on any error. */
const runnerCount = (url: string) =>
  runOn(
    url,
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const rows = yield* sql<{ readonly n: number }>`SELECT count(*)::int AS n FROM cluster.cluster_runners`;
      return rows[0]?.n ?? 0;
    }),
  ).catch(() => 0);

/** Polls until the execution is complete, failing early with the transcript if the worker exits first. */
const awaitCompletion = (executionId: string, worker: BunChild) =>
  Effect.gen(function* () {
    const deadline = Date.now() + TEST_TIMEOUT - 15_000;
    while (Date.now() < deadline) {
      const polled = yield* walk.workflow.poll(executionId);
      if (Option.isSome(polled) && polled.value._tag === "Complete") return polled.value.exit;
      if (worker.ended()) return yield* Effect.die(new Error(`the worker exited first\n${worker.transcript()}`));
      yield* Effect.sleep(Duration.millis(POLL_MILLIS));
    }
    return yield* Effect.die(new Error(`the execution did not complete\n${worker.transcript()}`));
  });

describe("the worker process", () => {
  it.live(
    "REQ-139, REQ-419: completes a job started through the storage-only client, once, with one terminal event, and exports nothing when telemetry is off",
    () =>
      Effect.gen(function* () {
        const url = bootstrapped.url;
        const outcome = yield* bootstrap(url);
        expect(outcome._tag).toBe("Seeded");

        const [receipt] = generateReceipts({ seed: 26, count: 1, prefix: "WK", from: "2026-12-01", days: 1 });
        if (receipt === undefined) return yield* Effect.die(new Error("no synthetic receipt"));
        const jobId = JobId.make(Bun.randomUUIDv7());

        yield* Effect.gen(function* () {
          const repository = yield* SimRepository;
          yield* repository.write([receipt.row]);
          const settings = yield* Settings;
          const { policyVersionId } = yield* settings.policy;
          const record = yield* recordOf<typeof receiptPack>();
          const imageId = yield* record.storeImage(receipt.image, "image/png");
          expect(imageId).toBe(ImageId.make(receipt.imageId));
          yield* record.append({
            event: {
              _tag: "JobReceived",
              jobId,
              item: receiptPack.recordItem({ image: receipt.image }, [imageId]),
              submitter: UserId.make(Bun.randomUUIDv7()),
              policyVersionId,
            },
          });
        }).pipe(Effect.provide(kernelOn(url)));

        const executionId = yield* walk.workflow
          .execute({ jobId }, { discard: true })
          .pipe(Effect.provide(Layer.fresh(clientOn(url))));

        otlp.hits = 0;
        const worker = spawnBun("worker.ts", workerEnv(url, "off"));
        const exit = yield* awaitCompletion(executionId, worker).pipe(Effect.provide(Layer.fresh(clientOn(url))));
        expect(Exit.isSuccess(exit), worker.transcript()).toBe(true);
        // REQ-419: export off, so nothing reached the endpoint, over two more metric intervals.
        yield* Effect.sleep(Duration.millis(2_500));
        expect(otlp.hits, worker.transcript()).toBe(0);

        const stored = yield* Effect.gen(function* () {
          const record = yield* Record;
          return yield* record.eventsOfJob(jobId);
        }).pipe(Effect.provide(kernelOn(url)));
        const types = stored.map((s) => s.type);
        expect(types.filter((type) => type === "JobReceived")).toHaveLength(1);
        expect(types.filter((type) => type === "DuplicateChecked")).toHaveLength(1);
        const terminal = types.filter((type) => type === "DecisionIssued" || type === "HandedOff");
        expect(terminal, worker.transcript()).toHaveLength(1);
      }),
    TEST_TIMEOUT,
  );

  it.live(
    "REQ-419 control: with TELEMETRY_EXPORT=true the worker reaches the same endpoint",
    () =>
      Effect.gen(function* () {
        otlp.hits = 0;
        const worker = spawnBun("worker.ts", workerEnv(bootstrapped.url, "on"));
        const deadline = Date.now() + 30_000;
        while (otlp.hits === 0 && Date.now() < deadline && !worker.ended()) yield* Effect.sleep(Duration.millis(200));
        expect(otlp.hits, worker.transcript()).toBeGreaterThan(0);
      }),
    TEST_TIMEOUT,
  );

  it.live(
    "refuses to boot on a database that was never bootstrapped, logging the tag only",
    () =>
      Effect.gen(function* () {
        const worker = spawnBun("worker.ts", workerEnv(unbootstrapped.url));
        const ended = yield* Effect.promise(() => worker.exited).pipe(
          Effect.timeout(Duration.millis(TEST_TIMEOUT - 15_000)),
          Effect.option,
        );
        expect(Option.isSome(ended), worker.transcript()).toBe(true);
        if (Option.isSome(ended)) expect(ended.value.code, worker.transcript()).not.toBe(0);
        const output = [...worker.stdout, ...worker.stderr].join("\n");
        expect(output, worker.transcript()).toContain("SettingsUnavailable");
        expect(output).not.toContain(unbootstrapped.name);
        expect(output).not.toContain("postgres://");
        expect(output).not.toMatch(/^\s+at\s/m);
      }),
    TEST_TIMEOUT,
  );

  it.live(
    "story 86: a worker that is up and is sent SIGTERM shuts down and exits 0",
    () =>
      Effect.gen(function* () {
        const outcome = yield* bootstrap(stopped.url);
        expect(outcome._tag).toBe("Seeded");
        const worker = spawnBun("worker.ts", workerEnv(stopped.url));
        // Up: its runner has registered, so `main.ts` has run and its signal handlers are in place.
        const deadline = Date.now() + 40_000;
        while (
          Date.now() < deadline &&
          !worker.ended() &&
          (yield* Effect.promise(() => runnerCount(stopped.url))) === 0
        )
          yield* Effect.sleep(Duration.millis(200));
        expect(worker.ended(), worker.transcript()).toBe(false);
        expect(yield* Effect.promise(() => runnerCount(stopped.url)), worker.transcript()).toBeGreaterThan(0);

        process.kill(worker.pid, "SIGTERM");
        // Shutdown is not capped: an interrupted cron tick takes about 16 s, inside systemd's 30 s.
        const ended = yield* Effect.promise(() => worker.exited).pipe(
          Effect.timeout(Duration.millis(40_000)),
          Effect.option,
        );
        expect(Option.getOrUndefined(ended), worker.transcript()).toEqual({ code: 0, signal: null });
      }),
    TEST_TIMEOUT,
  );
});
