/**
 * The Inbox (story 22, INV-3, INV-17, AD-3, AD-17, AD-22): the one way in. `accept(message, principal)` decodes the
 * message against the pack's five in messages (default options: an identity key a caller adds is dropped), checks
 * the principal's role against the variant's line in `roles.ts` (per subject for a `Review`), and hands the variant
 * to its line in `handlers`. The principal is always the argument, read from the session by the caller, never a
 * payload field.
 *
 * `Inbox.layer(walk)` is handed the walk's DEFINITION (the server imports it to start executions); the Inbox starts
 * it with `{ discard: true }` and never runs it.
 */
import { RoleRefused } from "@kernel/domain/api/errors";
import type { Principal } from "@kernel/domain/api/session";
import { inMessageOf } from "@kernel/domain/messages/in/index";
import { Context, Effect, Layer, Schema } from "effect";
import { Pack } from "../pack.js";
import { handlers, type VariantTag } from "./dispatch.js";
import { MessageRefused } from "./errors.js";
import type { Accepted, WalkDefinition } from "./job.js";
import { mayAsk } from "./roles.js";

export type { Accepted, WalkDefinition } from "./job.js";

type Handled = ReturnType<(typeof handlers)[VariantTag]["handle"]>;

/** Every refusal or failure `accept` may end in, each a field-free tag. */
export type InboxError = MessageRefused | RoleRefused | Effect.Error<Handled>;

/** The services the handlers read. A later handler adds its service here. */
export type InboxServices = Effect.Services<Handled>;

export interface InboxShape {
  /** Decodes, checks the role, and dispatches one in message from `principal`. */
  accept(message: unknown, principal: Principal): Effect.Effect<Accepted, InboxError>;
}

export class Inbox extends Context.Service<Inbox, InboxShape>()("@kernel/kernel/inbox/Inbox") {
  /** The Inbox over the walk it starts. Requires the pack, Record, Db, Settings and a workflow engine. */
  static readonly layer = (walk: WalkDefinition): Layer.Layer<Inbox, never, InboxServices | Pack> =>
    Layer.effect(
      Inbox,
      Effect.gen(function* () {
        const context = yield* Effect.context<InboxServices | Pack>();
        const pack = yield* Pack;
        // A documented narrowing: a pack's Schemas need no services.
        const decode = Schema.decodeUnknownEffect(
          inMessageOf(pack) as unknown as Schema.ConstraintDecoder<{ readonly _tag: VariantTag }>,
        );

        const accept = (message: unknown, principal: Principal) =>
          Effect.gen(function* () {
            // The decode's error quotes the message; only the tag leaves.
            const decoded = yield* Effect.mapError(decode(message), () => new MessageRefused());
            // The one role check: a refusal reads and appends nothing.
            if (!mayAsk(decoded, principal.role)) return yield* new RoleRefused();
            const entry = handlers[decoded._tag];
            return yield* entry.handle(decoded, { principal, walk }) as Handled;
          }).pipe(Effect.provideContext(context));

        return Inbox.of({ accept });
      }),
    );
}
