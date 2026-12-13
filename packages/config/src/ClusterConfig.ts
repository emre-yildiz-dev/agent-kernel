import { Config, Context, Effect, Layer, Schema } from "effect";

export interface ClusterConfigShape {
  /** How often a process reads the engine's tables for work and replies, in milliseconds. */
  readonly pollIntervalMillis: number;
  /** Age after which the rows of a finished engine execution are deleted, in days. */
  readonly retentionDays: number;
  /** Connection cap of the engine's own PostgreSQL pool, separate from `DbConfig.poolSize`. */
  readonly poolSize: number;
  /** The runner's identity, not an address anything listens on. Run one worker. */
  readonly runnerHost: string;
  /** The port half of the runner's identity. Nothing listens on it. */
  readonly runnerPort: number;
}

const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));

/**
 * The durable engine's settings. Every name is prefixed: `effect/cluster`'s own environment reader takes names such
 * as `HOST` and `PORT` that other tools set for other reasons.
 */
export class ClusterConfig extends Context.Service<ClusterConfig, ClusterConfigShape>()("config/ClusterConfig") {
  static layer = Layer.effect(
    ClusterConfig,
    Config.all({
      pollIntervalMillis: Config.schema(PositiveInt, "CLUSTER_POLL_INTERVAL_MS").pipe(Config.withDefault(1000)),
      retentionDays: Config.schema(PositiveInt, "CLUSTER_RETENTION_DAYS").pipe(Config.withDefault(7)),
      poolSize: Config.schema(PositiveInt, "CLUSTER_POOL_SIZE").pipe(Config.withDefault(20)),
      runnerHost: Config.NonEmptyString("CLUSTER_RUNNER_HOST").pipe(Config.withDefault("127.0.0.1")),
      runnerPort: Config.Port("CLUSTER_RUNNER_PORT").pipe(Config.withDefault(34431)),
    }).pipe(
      Effect.map(({ pollIntervalMillis, retentionDays, poolSize, runnerHost, runnerPort }) => ({
        pollIntervalMillis,
        retentionDays,
        poolSize,
        runnerHost,
        runnerPort,
      })),
    ),
  );
}
