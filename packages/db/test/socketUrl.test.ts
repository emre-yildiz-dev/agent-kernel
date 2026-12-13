import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { DbConfig } from "@kernel/config/DbConfig";
import { Db } from "@kernel/db/Db";
import { DbLive } from "@kernel/db/DbLive";
import { Duration, Effect, Exit, Layer, Redacted } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { SqlError } from "effect/sql/SqlError";

/**
 * `DbLive` (with `Db.layer`) over the box's socket form of `DATABASE_URL` (REQ-468, AD-25). No PostgreSQL is needed.
 *
 * The real `/run/postgresql` is never dialled: the URL's socket directory is swapped for a temporary one, where a
 * listener on `.s.PGSQL.5432` reads the startup packet (user, database, `statement_timeout`) and hangs up. The URL
 * goes through `DbLive` itself, which re-serialises it to add `statement_timeout`, so the test covers that step too.
 * Case (b) fails before any connection: the listener counts none.
 */

/** A pool of its own over `url`. `Layer.fresh`: `DbLive` and `Db.layer` are module constants, memoized. */
const layerFor = (url: string) =>
  Layer.fresh(
    Db.layer.pipe(
      Layer.provideMerge(DbLive),
      Layer.provide(Layer.succeed(DbConfig, { url: Redacted.make(url), poolSize: 1, statementTimeoutMillis: 10_000 })),
    ),
  );

/** One statement over `url`, expected to fail (the listener hangs up): its exit. */
const attempt = (url: string) =>
  Effect.exit(
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      return yield* sql.unsafe("SELECT 1").pipe(Effect.timeout(Duration.seconds(5)));
    }).pipe(Effect.provide(layerFor(url))),
  );

/**
 * A listener on `<tmp>/.s.PGSQL.5432`, the URL with `/run/postgresql` replaced by `<tmp>`, and one attempt over it:
 * the attempt's exit, the first startup packet's parameters (if any connection came) and the number of connections.
 */
const throughFakeSocket = (url: string) =>
  Effect.gen(function* () {
    const dir = mkdtempSync(join(tmpdir(), "pgsock-"));
    let connections = 0;
    let resolvePacket: (params: Record<string, string>) => void = () => {};
    const received = new Promise<Record<string, string>>((resolve) => {
      resolvePacket = resolve;
    });
    const server = createServer((socket) => {
      connections += 1;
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
    yield* Effect.promise(
      () => new Promise<void>((resolve) => server.listen(join(dir, ".s.PGSQL.5432"), () => resolve())),
    );
    // Cleanup through Effect, not a JS `finally`: the generator driver drops the iterator when a yielded effect fails.
    return yield* Effect.gen(function* () {
      const exit = yield* attempt(url.replace("host=/run/postgresql", `host=${dir}`));
      const packet = yield* Effect.promise(() => received).pipe(Effect.timeout(Duration.seconds(2)), Effect.option);
      return { exit, packet, connections: () => connections };
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          server.close();
          rmSync(dir, { recursive: true, force: true });
        }),
      ),
    );
  });

describe("DbLive with the socket form of DATABASE_URL", () => {
  it.live(
    "(a) ?host=<dir>&user=kernel_sim: the startup packet names the role, the database and statement_timeout",
    () =>
      Effect.gen(function* () {
        const { packet } = yield* throughFakeSocket("postgresql:///kernel_sim?host=/run/postgresql&user=kernel_sim");
        // A packet arrived at all: the socket directory from `host=` is the address used.
        expect(packet._tag).toBe("Some");
        if (packet._tag !== "Some") return;
        expect(packet.value.user).toBe("kernel_sim");
        expect(packet.value.database).toBe("kernel_sim");
        expect(packet.value.statement_timeout).toBe("10000");
        // Peer authentication: no password anywhere in the packet.
        expect(Object.keys(packet.value)).not.toContain("password");
      }),
  );

  it.live("(b) a user before an empty host is REFUSED: a SqlError 'Invalid connection URL', no connection", () =>
    Effect.gen(function* () {
      const { exit, connections } = yield* throughFakeSocket(
        "postgresql://kernel_sim@/kernel_sim?host=/run/postgresql",
      );
      expect(Exit.isFailure(exit)).toBe(true);
      const reason = Exit.isFailure(exit) ? exit.cause.reasons.find((r) => r._tag === "Fail") : undefined;
      const failure = reason?._tag === "Fail" ? reason.error : undefined;
      expect(failure).toBeInstanceOf(SqlError);
      expect(String((failure as SqlError).message)).toContain("Invalid connection URL");
      expect(connections()).toBe(0);
    }),
  );
});
