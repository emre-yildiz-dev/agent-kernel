import { BunCrypto } from "@effect/platform-bun";
import type { ClusterConfigShape } from "@kernel/config/ClusterConfig";
import { Duration, Layer, Option } from "effect";
import {
  type MessageStorage,
  RunnerAddress,
  RunnerHealth,
  Runners,
  Sharding,
  ShardingConfig,
  SqlMessageStorage,
  SqlRunnerStorage,
} from "effect/cluster";
import type { SqlClient } from "effect/sql/SqlClient";

/**
 * The sharding config of the worker, the ONLY runner (AD-4).
 *
 * Built with `ShardingConfig.layer` from `ClusterConfig`, never with upstream's environment reader: that one reads
 * `HOST`, `PORT`, `LISTEN_HOST`, `SHARD_GROUPS` and more from the ambient environment, which a container sets for
 * other reasons. A routine `PORT`/`HOST` would change the runner's identity, and `SHARD_GROUPS=x` would make it run
 * nothing. Every field not passed here is `ShardingConfig.defaults`, which reads nothing.
 *
 * `runnerAddress` is `Some`: it is the runner's identity row in `cluster_runners`, and `None` would make the process
 * a client. Nothing listens on it: `runnerListenAddress` is read only by the socket and HTTP server layers, which
 * this package does not use.
 */
export const runnerShardingConfig = (config: ClusterConfigShape): Layer.Layer<ShardingConfig.ShardingConfig> =>
  ShardingConfig.layer({
    runnerAddress: Option.some(RunnerAddress.make(config.runnerHost, config.runnerPort)),
    runnerListenAddress: Option.none(),
    entityMessagePollInterval: Duration.millis(config.pollIntervalMillis),
    entityReplyPollInterval: Duration.millis(config.pollIntervalMillis),
  });

/**
 * The sharding config of a storage-only client (the server): no runner address, so it owns no shards and executes
 * nothing. It writes messages to storage and reads replies from it, and needs no network path to the runner.
 * Explicit `None`: the default is `Some(localhost:34431)`, which would make the server a second runner.
 */
export const clientShardingConfig = (config: ClusterConfigShape): Layer.Layer<ShardingConfig.ShardingConfig> =>
  ShardingConfig.layer({
    runnerAddress: Option.none(),
    entityMessagePollInterval: Duration.millis(config.pollIntervalMillis),
    entityReplyPollInterval: Duration.millis(config.pollIntervalMillis),
  });

/**
 * `Sharding` over SQL storage with no transport: upstream's single-runner composition with its environment-read
 * config replaced by an explicit one. `Runners.layerNoop` and `RunnerHealth.layerNoop` mean no socket, no ping and
 * no route between processes: every message goes through `cluster_messages`.
 */
export const shardingOverStorage = (
  config: Layer.Layer<ShardingConfig.ShardingConfig>,
): Layer.Layer<Sharding.Sharding | Runners.Runners | MessageStorage.MessageStorage, never, SqlClient> =>
  Sharding.layer.pipe(
    Layer.provideMerge(Runners.layerNoop),
    Layer.provideMerge(SqlMessageStorage.layer.pipe(Layer.provide(BunCrypto.layerDigest))),
    // orDie: a failure to create or migrate the runner tables at boot is a deployment fault (a missing `cluster`
    // schema, a missing privilege), not an outcome any caller can act on. Upstream's single runner does the same.
    Layer.provide([Layer.orDie(SqlRunnerStorage.layer), RunnerHealth.layerNoop]),
    Layer.provide(config),
  );
