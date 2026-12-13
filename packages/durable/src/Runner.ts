import { ClusterConfig } from "@kernel/config/ClusterConfig";
import type { DbConfig } from "@kernel/config/DbConfig";
import { Effect, Layer } from "effect";
import { ClusterWorkflowEngine, type Sharding } from "effect/cluster";
import type { SqlError } from "effect/sql/SqlError";
import type { WorkflowEngine } from "effect/workflow";
import { ClusterSqlLive } from "./ClusterSql.js";
import { runnerShardingConfig, shardingOverStorage } from "./Sharding.js";

/**
 * The worker's engine: the only runner, with no socket listener (AD-4).
 *
 * Provides `WorkflowEngine` for every defined workflow's `layer(body)` and `Sharding` for every `defineCron` layer.
 * It executes every message stored for them, whichever process stored it.
 *
 * `ClusterWorkflowEngine.layer` (which also registers the durable-clock entity) over `Sharding` over SQL storage, on
 * `ClusterSqlLive`, with a `ShardingConfig` built from `ClusterConfig`. Nothing here reads the ambient environment.
 *
 * ONE runner per identity: a second process with the same `CLUSTER_RUNNER_HOST`/`CLUSTER_RUNNER_PORT` registers the
 * same row, holds no shard, and executes nothing until the first is gone. Run one worker.
 */
export const WorkflowRunnerLive: Layer.Layer<
  WorkflowEngine.WorkflowEngine | Sharding.Sharding,
  SqlError,
  ClusterConfig | DbConfig
> = Layer.unwrap(
  Effect.map(ClusterConfig, (config) =>
    ClusterWorkflowEngine.layer.pipe(Layer.provideMerge(shardingOverStorage(runnerShardingConfig(config)))),
  ),
).pipe(Layer.provide(ClusterSqlLive));
