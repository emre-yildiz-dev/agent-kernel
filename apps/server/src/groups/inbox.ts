/**
 * The five in messages (story 25, REQ-131, REQ-132, REQ-134, INV-3, INV-17, AD-3, AD-17, AD-22): one handler, written
 * once, for every endpoint of the inbox group. It hands the decoded payload to `Inbox.accept` with the session's
 * principal (never a payload field), answers from what the Inbox accepted (the endpoint's ids, or no content), and maps
 * every failure through `toDeclared`. The `Job` upload is the one message built here: its multipart file's bytes become
 * the item's image. A message or variant a later story builds needs no line in this file.
 */
import { CurrentPrincipal } from "@kernel/domain/api/session";
import { Inbox } from "@kernel/kernel/inbox/Inbox";
import { ReceiptApi } from "@kernel/receipts/api";
import { Effect, FileSystem } from "effect";
import type { Multipart } from "effect/http";
import { HttpApiBuilder, HttpApiSchema } from "effect/http-api";
import { toDeclared } from "../errors.js";
import { everyHandled } from "./handled.js";

const group = ReceiptApi.groups.inbox;
type Name = keyof typeof group.endpoints;

export const InboxGroupLive = HttpApiBuilder.group(ReceiptApi, "inbox", (handlers) =>
  Effect.gen(function* () {
    const inbox = yield* Inbox;
    const fs = yield* FileSystem.FileSystem;

    /** The in message of a decoded payload: the payload itself, except the `Job` upload's file, read back as bytes. */
    const messageOf = (name: Name, payload: unknown) =>
      name === "job"
        ? Effect.map(fs.readFile((payload as { readonly image: Multipart.PersistedFile }).image.path), (image) => ({
            _tag: "Job",
            item: { image },
          }))
        : Effect.succeed(payload);

    const accept = (name: Name) => {
      const endpoint = group.endpoints[name];
      const noContent = [...endpoint.success].every((schema) => HttpApiSchema.isNoContent(schema.ast));
      return ({ payload }: { readonly payload: unknown }) =>
        Effect.gen(function* () {
          const principal = yield* CurrentPrincipal;
          const accepted = yield* inbox.accept(yield* messageOf(name, payload), principal);
          return noContent ? undefined : accepted;
        }).pipe(toDeclared(endpoint));
    };

    return everyHandled(handlers, (loose) =>
      (Object.keys(group.endpoints) as Array<Name>).reduce((added, name) => added.handle(name, accept(name)), loose),
    );
  }),
);
