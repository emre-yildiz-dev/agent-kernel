import { PgClient } from "@effect/sql-pg";
import { ClusterConfig } from "@kernel/config/ClusterConfig";
import { DbConfig } from "@kernel/config/DbConfig";
import { Effect, Layer } from "effect";
import type { SqlClient } from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

/**
 * The PostgreSQL schema every `cluster_*` table of the durable engine lives in. None may appear in `public`.
 *
 * The schema itself is created by `packages/db`'s migration `20261212172843_record_and_projections`. The six tables
 * inside it are created and migrated by `effect/cluster`'s own storage (`SqlMessageStorage`, `SqlRunnerStorage`)
 * when a runner or a client is built. No migration of this repository creates them.
 */
export const CLUSTER_SCHEMA = "cluster";

/**
 * The durable engine's own `PgClient`: a pool separate from `DbLive`'s, on the same `DATABASE_URL`, with
 * `search_path` set to `cluster` on every physical connection through the startup packet (AD-4).
 *
 * `effect/cluster` issues unqualified table names (`cluster_messages`, …), so the search path is what puts its
 * tables in `cluster` rather than `public`. A separate pool also keeps the engine's polling and its migration-time
 * `LOCK TABLE … IN ACCESS EXCLUSIVE MODE` off the kernel's connections, and the other way round.
 *
 * Takes only the URL from `DbConfig`. The pool size is `ClusterConfig.poolSize`.
 *
 * `statement_timeout` IS PINNED TO 0 (off) on this pool, and the pin beats anything `DATABASE_URL` carries
 * (`?options=-c statement_timeout=N` reaches the startup packet; a startup parameter is applied after it). The
 * engine runs statements that are designed to wait: the migrator's table lock while another process migrates at
 * boot, and the `SELECT … FOR UPDATE` claims of its message and runner storage. Upstream ends several of those paths
 * in `orDie`, so a timeout there would turn ordinary contention into a failed boot. `DbConfig`'s statement budget
 * stays on the kernel's own pool. `test/clusterEngine.integration.test.ts` reads both settings back.
 *
 * ONE constant, on purpose: layers are shared by reference within a build, so the runner and the client of one
 * process share one pool. A second `PgClient.layer` call would be a second pool.
 */
export const ClusterSqlLive: Layer.Layer<PgClient.PgClient | SqlClient, SqlError, DbConfig | ClusterConfig> =
  Layer.unwrap(
    Effect.gen(function* () {
      const db = yield* DbConfig;
      const cluster = yield* ClusterConfig;
      return PgClient.layer({
        url: db.url,
        applicationName: CLUSTER_SCHEMA,
        maxConnections: cluster.poolSize,
        // A string, as every startup parameter is. See "IS PINNED TO 0" above.
        startupParameters: { search_path: CLUSTER_SCHEMA, statement_timeout: "0" },
      });
    }),
  );
