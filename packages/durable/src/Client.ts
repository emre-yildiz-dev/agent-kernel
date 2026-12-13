import { ClusterConfig } from "@kernel/config/ClusterConfig";
import type { DbConfig } from "@kernel/config/DbConfig";
import { Effect, Layer } from "effect";
import { ClusterWorkflowEngine } from "effect/cluster";
import type { SqlError } from "effect/sql/SqlError";
import { WorkflowEngine } from "effect/workflow";
import { ClusterSqlLive } from "./ClusterSql.js";
import { clientShardingConfig, shardingOverStorage } from "./Sharding.js";

/**
 * The server's engine: a storage-only client. It never executes an execution (AD-4: the server starts workflows and
 * never runs them).
 *
 * A defined workflow's `execute(…, { discard: true })`, `poll` and an approval's `complete` write to and read from
 * the `cluster` tables; the worker's runner picks the messages up on its next poll. The client owns no shard and
 * needs no network path to the runner.
 *
 * `ClusterWorkflowEngine.make`, not `.layer`, which would also register the durable-clock entity, an entity only a
 * runner can serve. Same storage composition as the runner, with `runnerAddress: None`.
 *
 * Register no workflow body (a defined workflow's `layer(body)`) against this engine: it would hold a handler in a
 * process that holds no shard, so it would never execute here, and it would suggest that it might.
 */
export const WorkflowClientLive: Layer.Layer<WorkflowEngine.WorkflowEngine, SqlError, ClusterConfig | DbConfig> =
  Layer.unwrap(
    Effect.map(ClusterConfig, (config) =>
      Layer.effect(WorkflowEngine.WorkflowEngine, ClusterWorkflowEngine.make).pipe(
        Layer.provide(shardingOverStorage(clientShardingConfig(config))),
      ),
    ),
  ).pipe(Layer.provide(ClusterSqlLive));
