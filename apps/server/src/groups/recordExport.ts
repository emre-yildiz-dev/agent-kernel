/**
 * The record exports (story 25, REQ-135, REQ-137, REQ-341, REQ-354, INV-3, INV-17, INV-25, AD-20, AD-22 rule 6).
 *
 * Every export is one handler, written once: `Outbox.export(name, principal, { ...params, ...query })` for the
 * session's principal, added by a loop over the group's endpoint names, so an export a later story builds needs no
 * line here. Two endpoints are not record exports of that shape: `image`, the stored bytes unchanged with their stored
 * media type as `content-type`; and `updates`, the server-sent event stream of the principal's notices. Every failure
 * is mapped through `toDeclared`.
 */
import { CurrentPrincipal } from "@kernel/domain/api/session";
import { type ExportName, Outbox } from "@kernel/kernel/outbox/Outbox";
import { ReceiptApi } from "@kernel/receipts/api";
import { Effect } from "effect";
import { HttpApiBuilder, HttpApiSchema } from "effect/http-api";
import { toDeclared } from "../errors.js";
import { noticesFor, UpdateHub } from "../updates.js";
import { everyHandled } from "./handled.js";

const group = ReceiptApi.groups.recordExport;
type Name = keyof typeof group.endpoints;

/** The endpoints that are not one record export read by name. */
const notExports: ReadonlySet<Name> = new Set<Name>(["image", "updates"]);

export const RecordExportGroupLive = HttpApiBuilder.group(ReceiptApi, "recordExport", (handlers) =>
  Effect.gen(function* () {
    const outbox = yield* Outbox;
    const hub = yield* UpdateHub;

    const read = (name: ExportName) => {
      const declared = toDeclared(group.endpoints[name]);
      return (request: { readonly params?: object; readonly query?: object }) =>
        Effect.flatMap(CurrentPrincipal, (principal) =>
          outbox.export(name, principal, { ...request.params, ...request.query }),
        ).pipe(declared);
    };

    const imageDeclared = toDeclared(group.endpoints.image);
    const image = ({ params }: { readonly params: { readonly imageId: Parameters<Outbox["Service"]["image"]>[0] } }) =>
      Effect.gen(function* () {
        const principal = yield* CurrentPrincipal;
        const stored = yield* outbox.image(params.imageId, principal);
        return HttpApiSchema.withHeaders({ body: stored.bytes, headers: { "content-type": stored.mediaType } });
      }).pipe(imageDeclared);

    const updates = () => Effect.map(CurrentPrincipal, (principal) => noticesFor(hub, outbox, principal));

    return everyHandled(handlers, (loose) =>
      (Object.keys(group.endpoints) as Array<Name>)
        .filter((name) => !notExports.has(name))
        .reduce((added, name) => added.handle(name, read(name as ExportName)), loose)
        .handle("image", image)
        .handle("updates", updates),
    );
  }),
);
