import { Cause, Effect } from "effect";
import { AuthStoreFailed } from "../errors.js";

/**
 * The one narrowing point between this package and the database. Every query of `repo/` goes through it.
 *
 * A failure, typed or a defect, dies as a field-free `AuthStoreFailed`. The raw Drizzle error must not escape: its
 * message renders the statement with its bound parameters, and here those are password and token hashes. An
 * interruption is passed on unchanged.
 */
export const narrowStore = <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, never, R> =>
  Effect.catchCause(self, (cause) =>
    Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.die(new AuthStoreFailed()),
  );
