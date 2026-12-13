import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/effect-postgres/migrator";
import { Effect } from "effect";
import { Db } from "./Db.js";

/** `packages/db/drizzle`, resolved from this file rather than from the working directory. */
export const migrationsFolder = fileURLToPath(new URL("../drizzle", import.meta.url));

/**
 * Applies every pending migration in `packages/db/drizzle` to the database behind `Db`, in one transaction.
 *
 * Journal: `drizzle.__drizzle_migrations`, the same table `just db-migrate` (`drizzle-kit migrate`) reads and writes,
 * so a database migrated by either is up to date for the other.
 */
export const migrateDatabase = Effect.gen(function* () {
  const db = yield* Db;
  yield* migrate(db, { migrationsFolder, migrationsSchema: "drizzle", migrationsTable: "__drizzle_migrations" });
});
