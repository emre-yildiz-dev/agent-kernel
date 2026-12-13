/**
 * The refresh over the real client (REQ-238, AD-20): `UpdateFeed.layer` reads the `updates` export through
 * `ApiClient` from a fake server that answers with a server-sent event stream. Real time: the stream's chunks arrive
 * from outside any fiber, as they do from the network.
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Stream } from "effect";
import { type RefreshSignal, UpdateFeed } from "../src/refresh.js";
import { notice, UUID7 } from "./fixtures.js";
import { fakeServer, json } from "./support/fakeServer.js";

const encoded = JSON.stringify(notice);

/** A `text/event-stream` response that sends `events` and then stays open. */
const sse = (events: ReadonlyArray<string>) =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const event of events) controller.enqueue(new TextEncoder().encode(`data: ${event}\n\n`));
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );

const collect = (answer: Parameters<typeof fakeServer>[0], until: (out: ReadonlyArray<RefreshSignal>) => boolean) =>
  Effect.gen(function* () {
    const server = fakeServer(answer);
    const out: Array<RefreshSignal> = [];
    const feed = yield* Effect.service(UpdateFeed).pipe(
      Effect.provide(UpdateFeed.layer.pipe(Layer.provide(server.layer))),
    );
    yield* feed.signals.pipe(
      Stream.runForEach((signal) => Effect.sync(() => out.push(signal))),
      Effect.raceFirst(
        Effect.gen(function* () {
          while (!until(out)) yield* Effect.sleep("5 millis");
        }),
      ),
      Effect.timeout("2 seconds"),
    );
    return { out, server };
  });

describe("UpdateFeed over ApiClient", () => {
  it.live("a notice sent on the server's event stream asks for one refetch, naming its job (story 107)", () =>
    Effect.gen(function* () {
      const { out, server } = yield* collect(
        () => sse([encoded]),
        (signals) => signals.some((s) => s._tag === "RequestedRefetch"),
      );
      expect(out).toEqual([
        { _tag: "ChangedConnection", connection: "Connecting" },
        { _tag: "ChangedConnection", connection: "Live" },
        { _tag: "RequestedRefetch", reason: "notice", jobId: UUID7 },
      ]);
      expect(server.seen.map(({ method, path }) => `${method} ${path}`)).toEqual(["GET /api/exports/updates"]);
    }),
  );

  it.live("a refused stream (401) counts as down: Reconnecting", () =>
    Effect.gen(function* () {
      const { out, server } = yield* collect(
        () => json(401, { _tag: "NoSession" }),
        (signals) => signals.some((s) => s._tag === "ChangedConnection" && s.connection === "Reconnecting"),
      );
      expect(out.at(-1)).toEqual({ _tag: "ChangedConnection", connection: "Reconnecting" });
      expect(server.seen.length).toBe(1);
    }),
  );
});
