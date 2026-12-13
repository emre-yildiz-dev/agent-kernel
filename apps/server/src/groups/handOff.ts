/**
 * Read a job's `HandOff` (story 25, REQ-135): through the Outbox, for the session's principal, with every failure
 * mapped through `toDeclared` (`NotVisible` 404, `NotYetIssued` 409).
 */
import { CurrentPrincipal } from "@kernel/domain/api/session";
import { Outbox } from "@kernel/kernel/outbox/Outbox";
import { ReceiptApi } from "@kernel/receipts/api";
import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { toDeclared } from "../errors.js";

export const HandOffGroupLive = HttpApiBuilder.group(ReceiptApi, "handOff", (handlers) =>
  Effect.gen(function* () {
    const outbox = yield* Outbox;
    const declared = toDeclared(ReceiptApi.groups.handOff.endpoints.get);
    return handlers.handle("get", ({ params }) =>
      Effect.flatMap(CurrentPrincipal, (principal) => outbox.handOff(params.jobId, principal)).pipe(
        // A documented narrowing: the Outbox checked the value with the pack's own Schema.
        Effect.map((message) => message as never),
        declared,
      ),
    );
  }),
);
