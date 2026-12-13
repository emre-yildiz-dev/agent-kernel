import "./lifeline.js";
import { BunRuntime } from "@effect/platform-bun";
import { ClusterConfig } from "@kernel/config/ClusterConfig";
import { DbConfig } from "@kernel/config/DbConfig";
import { WorkflowRunnerLive } from "@kernel/durable/Runner";
import { Effect, Layer } from "effect";
import { twoStepsLayer } from "./workflows.js";

/**
 * The worker's half, as a process: `WorkflowRunnerLive` with the fixture workflow's body registered on it.
 *
 *   bun runner.ts <stepSleepMillis>
 *
 * Configured by the environment `spawnBun` builds (`DATABASE_URL` and the `CLUSTER_*` settings, read through
 * `@kernel/config`). Prints `FIXTURE runner pid=<pid>` first and `RUNNER READY` once every layer is built, then runs
 * until it is signalled.
 */
console.log(`FIXTURE runner pid=${process.pid}`);

const stepSleepMillis = Number(process.argv[2] ?? "1500");

const Main = twoStepsLayer(stepSleepMillis).pipe(
  Layer.provide(WorkflowRunnerLive),
  Layer.provide(Layer.mergeAll(ClusterConfig.layer, DbConfig.layer)),
);

Effect.gen(function* () {
  yield* Layer.build(Main);
  yield* Effect.sync(() => console.log("RUNNER READY"));
  return yield* Effect.never;
}).pipe(Effect.scoped, BunRuntime.runMain);
