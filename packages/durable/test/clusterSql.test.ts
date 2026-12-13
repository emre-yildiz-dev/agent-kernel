import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { ClusterConfig } from "@kernel/config/ClusterConfig";
import { DbConfig } from "@kernel/config/DbConfig";
import { CLUSTER_SCHEMA, ClusterSqlLive } from "@kernel/durable/ClusterSql";
import { recordingTracing } from "@kernel/observability/spans/spanRecorder";
import { Duration, Effect, Exit, Layer, Redacted } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { SqlError } from "effect/sql/SqlError";

/**
 * `ClusterSqlLive` with the box's socket URLs (AD-25: PostgreSQL listens on a local socket). No PostgreSQL is needed.
 *
 * The real `/run/postgresql` is never dialled: each URL's socket directory is swapped for a temporary one, where a
 * listener on `.s.PGSQL.5432` reads the startup packet (user, database, `search_path`, `statement_timeout`) and hangs
 * up. The attempt's span `server.address` shows the `host=` parameter is the address used. Case (c) fails before any
 * connection.
 */

const configsFor = (url: string) =>
  Layer.mergeAll(
    Layer.succeed(ClusterConfig, {
      pollIntervalMillis: 100,
      retentionDays: 7,
      poolSize: 1,
      runnerHost: "127.0.0.1",
      runnerPort: 34431,
    }),
    Layer.succeed(DbConfig, { url: Redacted.make(url), poolSize: 1, statementTimeoutMillis: 10_000 }),
  );

/** One statement on `ClusterSqlLive` over `url`, which is expected to fail; its exit and every span it ended. */
const attempt = (url: string) =>
  Effect.gen(function* () {
    const tracing = recordingTracing(false);
    const exit = yield* Effect.exit(
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        return yield* sql.unsafe("SELECT 1").pipe(Effect.timeout(Duration.seconds(5)));
      }).pipe(Effect.provide(Layer.mergeAll(ClusterSqlLive.pipe(Layer.provide(configsFor(url))), tracing.layer))),
    );
    return { exit, spans: tracing.exported() };
  });

/** The `server.address` of every span that has one. */
const addresses = (spans: ReadonlyArray<{ readonly attributes: Readonly<Record<string, unknown>> }>) =>
  new Set(spans.map((span) => span.attributes["server.address"]).filter((address) => address !== undefined));

/**
 * The URL with `/run/postgresql` replaced by a temporary socket directory, where a listener on `.s.PGSQL.5432` reads
 * the startup packet and hangs up: the packet's parameters, the spans of the attempt, and the directory used.
 */
const startupPacketFor = (url: string) =>
  Effect.gen(function* () {
    const dir = mkdtempSync(join(tmpdir(), "pgsock-"));
    let resolvePacket: (params: Record<string, string>) => void = () => {};
    const received = new Promise<Record<string, string>>((resolve) => {
      resolvePacket = resolve;
    });
    const server = createServer((socket) => {
      socket.once("data", (data: Buffer) => {
        // Int32 length, Int32 protocol version, then NUL-terminated name/value pairs and a final NUL.
        const fields = data.subarray(8).toString("utf8").split("\0");
        const params: Record<string, string> = {};
        for (let i = 0; i + 1 < fields.length && fields[i] !== ""; i += 2) {
          params[fields[i] as string] = fields[i + 1] as string;
        }
        resolvePacket(params);
        socket.destroy();
      });
    });
    server.listen(join(dir, ".s.PGSQL.5432"));
    // Cleanup through Effect, not a JS `finally`: the generator driver drops the iterator when a yielded effect fails
    // (the timeout below, when nothing connects) or is interrupted, so a `finally` here would never run.
    return yield* Effect.gen(function* () {
      const { spans } = yield* attempt(url.replace("host=/run/postgresql", `host=${dir}`));
      const packet = yield* Effect.promise(() => received).pipe(Effect.timeout(Duration.seconds(5)));
      return { packet, spans, dir };
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          server.close();
          rmSync(dir, { recursive: true, force: true });
        }),
      ),
    );
  });

describe("ClusterSqlLive with a socket URL", () => {
  it.live("(a) ?host=<dir>&user=kernel_sim: connects to <dir>, sends user kernel_sim and search_path cluster", () =>
    Effect.gen(function* () {
      const { packet, spans, dir } = yield* startupPacketFor(
        "postgresql:///kernel_sim?host=/run/postgresql&user=kernel_sim",
      );
      // The `host=` parameter is the address used.
      expect(addresses(spans)).toEqual(new Set([dir]));
      expect(packet.user).toBe("kernel_sim");
      expect(packet.database).toBe("kernel_sim");
      expect(packet.search_path).toBe(CLUSTER_SCHEMA);
      expect(packet.statement_timeout).toBe("0");
    }),
  );

  it.live("(b) ?host=<dir>: connects to <dir>, sends search_path cluster", () =>
    Effect.gen(function* () {
      const { packet, spans, dir } = yield* startupPacketFor("postgresql:///kernel_sim?host=/run/postgresql");
      expect(addresses(spans)).toEqual(new Set([dir]));
      expect(packet.database).toBe("kernel_sim");
      expect(packet.search_path).toBe(CLUSTER_SCHEMA);
    }),
  );

  it.live(
    "(c) a user before an empty host is REFUSED: a config SqlError, 'Invalid connection URL' (a known limit)",
    () =>
      Effect.gen(function* () {
        // WHATWG `new URL` rejects userinfo with an empty host, so @effect/sql-pg's URL parser fails. ClusterSqlLive
        // does not work around it: spell the user as `?user=` (case a).
        const { exit, spans } = yield* attempt("postgresql://kernel_sim@/kernel_sim?host=/run/postgresql");
        expect(Exit.isFailure(exit)).toBe(true);
        const error = Exit.isFailure(exit) ? exit.cause.reasons.find((reason) => reason._tag === "Fail") : undefined;
        const failure = error?._tag === "Fail" ? error.error : undefined;
        expect(failure).toBeInstanceOf(SqlError);
        expect(String((failure as SqlError).message)).toContain("Invalid connection URL");
        // Refused before any connection: no span names an address.
        expect(addresses(spans)).toEqual(new Set());
      }),
  );
});
