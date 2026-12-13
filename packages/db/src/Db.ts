import * as PgDrizzle from "drizzle-orm/effect-postgres";
import { Context, Effect, Layer } from "effect";

/**
 * `PgDrizzle.make` builds the Drizzle handle over the `PgClient` in context. `DefaultServices` supplies Drizzle's
 * logger and cache as no-ops, so the only requirement left is `PgClient`, which `DbLive` provides.
 *
 * Tables are not passed in: the core query builder resolves them from the table objects in `./schema/*.js`, which
 * callers import by subpath.
 */
const dbEffect = PgDrizzle.make();

/** The Drizzle database handle, with `$client`. */
export type DbShape = Effect.Success<typeof dbEffect>;

/** The Drizzle database as a service. Requires `PgClient` (from `DbLive`). */
export class Db extends Context.Service<Db, DbShape>()("db/Db") {
  static layer = Layer.effect(Db, dbEffect.pipe(Effect.provide(PgDrizzle.DefaultServices)));
}
