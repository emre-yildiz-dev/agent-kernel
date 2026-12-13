/**
 * `just cli migrate` (story 82; REQ-436, REQ-481; AD-25): applies the migrations shipped in the package
 * (`packages/db/drizzle`) to the database `DATABASE_URL` names, with no network beyond that database. The NixOS
 * module's `agent-kernel-<n>-migrate` unit runs it as the instance's role, which so owns the schemas it creates,
 * `cluster` included. It creates no database: on the box PostgreSQL's ensure step has made it.
 *
 * `runMigrate` succeeds or fails; it never touches `process`. Only the default export turns a failure or defect into
 * `migrate failed: <Tag>` on stderr (the tag only, never a message: INV-18) and `process.exitCode = 1`.
 */

import { DbConfig } from "@kernel/config/DbConfig";
import { Db } from "@kernel/db/Db";
import { DbLive } from "@kernel/db/DbLive";
import { migrateDatabase } from "@kernel/db/migrate";
import { Cause, Console, Effect, Layer } from "effect";

/** The migrations over a pool of its own from `DbConfig.layer`; prints `migrated`. */
export const runMigrate = Effect.gen(function* () {
  yield* migrateDatabase.pipe(
    Effect.provide(Layer.fresh(Db.layer.pipe(Layer.provideMerge(DbLive), Layer.provide(DbConfig.layer)))),
  );
  yield* Console.log("migrated");
});

/** The tag of a failure or defect, never its message. */
const tagOf = (cause: Cause.Cause<unknown>): string => {
  const squashed = Cause.squash(cause) as { readonly _tag?: unknown };
  return typeof squashed?._tag === "string" ? squashed._tag : "Defect";
};

export default runMigrate.pipe(
  Effect.catchCause((cause) =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.interrupt
      : Console.error(`migrate failed: ${tagOf(cause)}`).pipe(
          Effect.andThen(
            Effect.sync(() => {
              process.exitCode = 1;
            }),
          ),
        ),
  ),
);
