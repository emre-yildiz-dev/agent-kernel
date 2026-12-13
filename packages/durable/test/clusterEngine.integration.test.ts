import { PgClient } from "@effect/sql-pg";
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { ClusterConfig } from "@kernel/config/ClusterConfig";
import { DbConfig } from "@kernel/config/DbConfig";
import { WorkflowClientLive } from "@kernel/durable/Client";
import { ClusterSqlLive } from "@kernel/durable/ClusterSql";
import { defineCron } from "@kernel/durable/defineCron";
import { defineWorkflow } from "@kernel/durable/defineWorkflow";
import { ClusterCallFailed } from "@kernel/durable/errors";
import { WorkflowRunnerLive } from "@kernel/durable/Runner";
import { ATTR_FAILURE_REASON } from "@kernel/durable/seal";
import { everythingTheExporterShips, recordingTracing } from "@kernel/observability/spans/spanRecorder";
import { type FreshDatabase, freshDatabase } from "@kernel/test-utils/freshDatabase";
import { type Cause, DateTime, Duration, Effect, Exit, Layer, Metric, Option, Redacted, Schema, Scope } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { Workflow } from "effect/workflow";
import { FakeDriverError, SECRET } from "./support/plantedSecret.js";
import { sealedFailures } from "./support/sealedCount.js";

/**
 * The durable engine in ONE process, against a database of this file's own: `WorkflowRunnerLive` executes,
 * `WorkflowClientLive` starts and polls, both over `ClusterSqlLive`. The live clock throughout (`it.live`).
 *
 * The items story 7 left for the cluster engine: (2) a body's failure is sealed on it, with its span and counter;
 * (3a) a payload its refinement refuses never reaches storage; (3b) a cron tick interrupted by a runner's shutdown is
 * not stored as a success. And `ClusterSqlLive`'s session settings, read back from the server.
 *
 * The runner and the client are SEPARATE builds: each provides a `WorkflowEngine`, and `ClusterSqlLive` is one
 * constant, so one build would give them one pool and one engine. The client is `Layer.fresh`.
 */

const RUNNER_PORT = 40_000 + Math.floor(Math.random() * 20_000);
const TIMEOUT = 60_000;

let database: FreshDatabase;

beforeAll(async () => {
  database = await freshDatabase("durable_cluster_engine");
}, 60_000);

afterAll(async () => {
  await database?.drop();
});

const configsFor = (url: string) =>
  Layer.mergeAll(
    Layer.succeed(ClusterConfig, {
      pollIntervalMillis: 100,
      retentionDays: 7,
      poolSize: 4,
      runnerHost: "127.0.0.1",
      runnerPort: RUNNER_PORT,
    }),
    Layer.succeed(DbConfig, { url: Redacted.make(url), poolSize: 2, statementTimeoutMillis: 10_000 }),
  );

/** Builds `layer` on the runner (with the file's config) into a scope the caller closes. */
const startRunner = (layer: Layer.Layer<never, never, RunnerServices>) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    yield* Layer.buildWithScope(
      layer.pipe(Layer.provide(WorkflowRunnerLive), Layer.provide(configsFor(database.url)), Layer.fresh),
      scope,
    );
    return scope;
  });

type RunnerServices = Layer.Success<typeof WorkflowRunnerLive>;

/** The client of this file's database, built per use. */
const onClient = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.suspend(() =>
    effect.pipe(Effect.provide(Layer.fresh(WorkflowClientLive.pipe(Layer.provide(configsFor(database.url)))))),
  );

const query = <A extends object>(text: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    return yield* sql.unsafe<A>(text);
  }).pipe(
    Effect.provide(Layer.fresh(PgClient.layer({ url: Redacted.make(database.url), maxConnections: 1 }))),
    Effect.orDie,
  );

const runRows = (workflowName: string) =>
  query<{ id: string }>(
    `SELECT id::text AS id FROM cluster.cluster_messages WHERE entity_type = 'Workflow/${workflowName}' AND tag = 'run'`,
  );

/** The stored replies to a workflow's `run` requests, as text. */
const storedReplies = (workflowName: string) =>
  Effect.map(
    query<{ payload: string }>(
      `SELECT r.payload::text AS payload FROM cluster.cluster_replies r
       JOIN cluster.cluster_messages m ON m.id = r.request_id
       WHERE m.entity_type = 'Workflow/${workflowName}' AND m.tag = 'run'`,
    ),
    (rows) => rows.map((row) => row.payload),
  );

/** Waits, polling every 100 ms, until `check` gives a value; dies with `what` after `millis`. */
const eventually = <A, E, R>(what: string, millis: number, check: Effect.Effect<Option.Option<A>, E, R>) =>
  Effect.gen(function* () {
    const end = Date.now() + millis;
    while (Date.now() < end) {
      const found = yield* check;
      if (Option.isSome(found)) return found.value;
      yield* Effect.sleep(Duration.millis(100));
    }
    return yield* Effect.die(new Error(`timed out after ${millis} ms waiting for ${what}`));
  });

describe("the cluster engine in one process", () => {
  it.live(
    "story 7 (2): a body that dies is Fail(WorkflowFailed), with the span's reason and one count, and no secret",
    () =>
      Effect.gen(function* () {
        const tracing = recordingTracing(true);
        const Def = defineWorkflow({
          name: "cluster-engine/body-dies@1",
          payload: { id: Schema.String },
          idempotencyKey: ({ id }) => id,
        });
        const result = yield* Effect.gen(function* () {
          const runner = yield* startRunner(Def.layer(() => Effect.die(new FakeDriverError(SECRET))));
          const polled = yield* onClient(
            Effect.gen(function* () {
              const executionId = yield* Def.execute({ id: "a" }, { discard: true });
              return yield* eventually(
                "a Complete result",
                30_000,
                Effect.map(
                  Def.poll(executionId),
                  Option.filter((result) => result._tag === "Complete"),
                ),
              );
            }),
          );
          yield* Scope.close(runner, Exit.void);
          return polled;
        }).pipe(Effect.provide(tracing.layer));

        expect(result._tag).toBe("Complete");
        const exit = result._tag === "Complete" ? result.exit : Exit.void;
        expect(Exit.isFailure(exit)).toBe(true);
        const reasons = Exit.isFailure(exit) ? exit.cause.reasons : [];
        expect(reasons.map((reason) => reason._tag)).toEqual(["Fail"]);
        expect(((reasons[0] as Cause.Fail<{ readonly _tag: string }>).error as { _tag: string })._tag).toBe(
          "WorkflowFailed",
        );
        expect(JSON.stringify(result)).not.toContain(SECRET);
        const stored = yield* storedReplies(Def._tag);
        expect(stored.length).toBeGreaterThan(0);
        expect(stored.join("\n")).not.toContain(SECRET);

        const spans = tracing.exported();
        const reasoned = spans.filter((span) => span.attributes[ATTR_FAILURE_REASON] !== undefined);
        // The span the seal annotates on this engine, pinned by measurement: the engine's entity span around the
        // `run` request, `Workflow/<name>.run` (on the in-memory engine it is `<name>.execute`).
        expect(reasoned.map((span) => `${span.name} ${String(span.attributes[ATTR_FAILURE_REASON])}`)).toEqual([
          `Workflow/${Def._tag}.run FakeDriverError`,
        ]);
        expect(spans.length).toBeGreaterThan(1);
        for (const span of spans) expect(everythingTheExporterShips(span), span.name).not.toContain(SECRET);
        expect((yield* sealedFailures).count("workflow", "FakeDriverError")).toBe(1);
        // `kernel_sealed_failures_total{site="workflow"}`, summed over every reason, is 1.
        const workflowSeries = (yield* Metric.snapshot).filter(
          (snapshot) => snapshot.id === "kernel_sealed_failures_total" && snapshot.attributes?.site === "workflow",
        );
        expect(workflowSeries.reduce((total, s) => total + (s.type === "Counter" ? Number(s.state.count) : 0), 0)).toBe(
          1,
        );

        // CONTROL: the same body through raw `Workflow.make` on the same engine stores the secret in its reply, so the
        // stored-reply check above can see one. (Measured: no span of the raw execution carries it, even unredacted,
        // because `CaptureDefects` folds the defect into the result; the span sweep above guards a regression.)
        const raw = recordingTracing(false);
        const Raw = Workflow.make("cluster-engine/raw-body-dies@1", {
          payload: { id: Schema.String },
          idempotencyKey: ({ id }) => id,
        });
        const rawResult = yield* Effect.gen(function* () {
          const runner = yield* startRunner(Raw.toLayer(() => Effect.die(new FakeDriverError(SECRET))));
          const polled = yield* onClient(
            Effect.gen(function* () {
              const executionId = yield* Raw.execute({ id: "a" }, { discard: true });
              return yield* eventually(
                "a Complete result",
                30_000,
                Effect.map(
                  Raw.poll(executionId),
                  Option.filter((result) => result._tag === "Complete"),
                ),
              );
            }),
          );
          yield* Scope.close(runner, Exit.void);
          return polled;
        }).pipe(Effect.provide(raw.layer));
        expect(rawResult._tag).toBe("Complete");
        expect((yield* storedReplies(Raw._tag)).join("\n")).toContain(SECRET);
      }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
    TIMEOUT,
  );

  it.live(
    "story 7 (3a): a payload its refinement refuses dies as ClusterCallFailed on the client; nothing is stored",
    () =>
      Effect.gen(function* () {
        const tracing = recordingTracing(true);
        // A refinement whose message quotes the value, as a careless custom check does.
        const Def = defineWorkflow({
          name: "cluster-engine/checked-payload@1",
          payload: {
            id: Schema.String.check(Schema.makeFilter((value: string) => value.length <= 3 || `rejected ${value}`)),
          },
          idempotencyKey: ({ id }) => id,
        });
        const exit = yield* onClient(
          Effect.exit(Effect.withSpan(Def.execute({ id: SECRET }, { discard: true }), "Caller.execute")),
        ).pipe(Effect.provide(tracing.layer));

        expect(Exit.isFailure(exit) && exit.cause.reasons.map((reason) => reason._tag)).toEqual(["Die"]);
        expect(Exit.isFailure(exit) && (exit.cause.reasons[0] as Cause.Die).defect).toBeInstanceOf(ClusterCallFailed);
        expect(yield* runRows("cluster-engine/checked-payload@1")).toEqual([]);
        const spans = tracing.exported();
        expect(spans.find((span) => span.name === "Caller.execute")).toBeDefined();
        for (const span of spans) expect(everythingTheExporterShips(span), span.name).not.toContain(SECRET);
      }),
    TIMEOUT,
  );

  it.live(
    "story 7 (3b): a cron tick interrupted by its runner's shutdown starts again on the next runner",
    () =>
      Effect.gen(function* () {
        const starts: Array<string> = [];
        const cron = defineCron({
          name: "cluster-engine/blocked-tick",
          cron: "* * * * * *",
          // Only the first start blocks, so the second runner finishes the tick and shuts down at once.
          execute: (scheduledAt) =>
            Effect.suspend(() => {
              const first = starts.length === 0;
              starts.push(DateTime.formatIso(scheduledAt));
              return first ? Effect.never : Effect.void;
            }),
        });

        const first = yield* startRunner(cron);
        const tick = yield* eventually(
          "the first tick",
          20_000,
          Effect.sync(() => Option.fromUndefinedOr(starts[0])),
        );
        // The runner's scope closes while the tick's body blocks: the shutdown interrupts it.
        yield* Scope.close(first, Exit.void);
        expect(starts.filter((iso) => iso === tick)).toHaveLength(1);

        const second = yield* startRunner(cron);
        yield* eventually(
          "the same tick to start again",
          20_000,
          Effect.sync(() => (starts.filter((iso) => iso === tick).length === 2 ? Option.some(true) : Option.none())),
        );
        yield* Scope.close(second, Exit.void);
      }),
    // The first runner's shutdown waits out upstream's 15 s entity termination timeout for the blocked tick.
    90_000,
  );

  it.live("ClusterSqlLive pins statement_timeout to 0 and search_path to cluster, whatever the URL says", () =>
    Effect.gen(function* () {
      const url = new URL(database.url);
      url.searchParams.set("options", "-c statement_timeout=1234");
      const show = (setting: string) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient;
          const rows = yield* sql.unsafe<{ value: string }>(`SELECT current_setting('${setting}') AS value`);
          return rows[0]?.value;
        });

      // CONTROL: the URL's `options` does reach an ordinary pool.
      expect(
        yield* show("statement_timeout").pipe(
          Effect.provide(Layer.fresh(PgClient.layer({ url: Redacted.make(url.toString()), maxConnections: 1 }))),
        ),
      ).toBe("1234ms");

      const cluster = Layer.fresh(ClusterSqlLive.pipe(Layer.provide(configsFor(url.toString()))));
      expect(yield* show("statement_timeout").pipe(Effect.provide(cluster))).toBe("0");
      expect(yield* show("search_path").pipe(Effect.provide(cluster))).toBe("cluster");
    }).pipe(Effect.orDie),
  );
});
