/**
 * A group's handlers added by a loop over its endpoint names (story 25): the one place the server's handler types are
 * loosened. Each handler is still written once and maps its failures through `toDeclared`; only the type-level list
 * of handled endpoints is lost in the loop, so `everyHandled` restores it after the loop has handled them all.
 */
import type { Session } from "@kernel/domain/api/session";
import type { Effect } from "effect";
import type { HttpApiBuilder, HttpApiEndpoint } from "effect/http-api";

/** A group's handlers as a loop sees them: any endpoint name, any request. */
export interface LooseHandlers {
  handle(name: string, handler: (request: never) => Effect.Effect<unknown, never, unknown>): LooseHandlers;
}

/**
 * Hands `handlers` to `add` loosely and returns them as a collection where every endpoint is handled, behind
 * `Session`. `add` must handle every endpoint of the group: `HttpApiBuilder.layer` dies on a missing one at boot.
 */
export const everyHandled = <Endpoints extends Record<string, HttpApiEndpoint.Constraint>>(
  handlers: HttpApiBuilder.Handlers<never, Endpoints>,
  add: (loose: LooseHandlers) => LooseHandlers,
): HttpApiBuilder.Handlers<Session, Endpoints, keyof Endpoints> =>
  add(handlers as unknown as LooseHandlers) as unknown as HttpApiBuilder.Handlers<Session, Endpoints, keyof Endpoints>;
