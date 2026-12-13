/**
 * The Effect UI binding of the refresh (REQ-238, REQ-239): a screen that watches an export as a `Query.Service` tagged
 * `RecordExports`, with `refreshSubscription`, on `TestHost`. The export's fetcher counts its calls.
 */
import { describe, expect, layer } from "@effect/vitest";
import { EnergyExport } from "@kernel/domain/messages/out/exports/energy";
import type { UpdateNotice } from "@kernel/domain/messages/out/exports/updates";
import { Effect, Layer, Schema, Stream } from "effect";
import { AsyncResult } from "effect/reactivity";
import { TestClock } from "effect/testing";
import { Component, Query, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { TestHost } from "effect/ui/testing";
import {
  Connection,
  POLL_INTERVAL,
  RecordExports,
  RefetchExports,
  refreshMessageFields,
  refreshSubscription,
  UpdateFeed,
} from "../src/refresh.js";
import { energyExport, notice } from "./fixtures.js";
import { fakeServer } from "./support/fakeServer.js";

let fetches = 0;

class EnergyQuery extends Query.Service<EnergyQuery>()("test/EnergyQuery", {
  success: EnergyExport,
  staleTime: "Infinity",
  tags: [RecordExports],
}) {
  static readonly layer = this.toLayer(() =>
    Effect.sync(() => {
      fetches += 1;
      return energyExport;
    }),
  );
}

const ScreenMessage = UiSchema.TaggedEnum({ ...refreshMessageFields });

const Screen = Html.component({
  name: "EnergyScreen",
  model: Schema.Struct({ connection: Connection }),
  message: ScreenMessage,
  queries: { energy: { query: EnergyQuery, args: () => ({}) } },
}).make({
  init: () => ({ connection: "Connecting" as const }),
  update: {
    RequestedRefetch: ($) => $.run(RefetchExports.make()),
    ChangedConnection: ($, { connection }) => $.evolve({ connection }),
  },
  view: (h, model) =>
    h.section.children(
      h.p.attr("role", "status").attr("aria-label", `Live updates: ${model.connection}`).children(model.connection),
      AsyncResult.match(h.queries.energy, {
        onInitial: () => h.p.children("Loading"),
        onFailure: () => h.p.children("Could not load"),
        onSuccess: ({ value }) => h.p.attr("data-test", "rows").children(String(value.perDecision.length)),
      }),
    ),
  subscriptions: () => [refreshSubscription],
});

const dot = HtmlLocator.role("status");

// The stub server sends one notice a second after the stream opens, then stays open.
const oneNotice: Stream.Stream<UpdateNotice> = Stream.fromEffect(Effect.as(Effect.sleep("1 second"), notice)).pipe(
  Stream.concat(Stream.never),
);
let failing = false;
let quiet = false;
const open = Effect.suspend(() => (failing ? Effect.fail("down") : Effect.succeed(quiet ? Stream.never : oneNotice)));

const ScreenTest = Screen.pipe(
  Component.provide(Layer.mergeAll(EnergyQuery.layer, RefetchExports.layer, UpdateFeed.layerFrom(open))),
);

layer(TestHost.layer(), { buildPerTest: true })("refresh on a screen", (it) => {
  describe("the export query", () => {
    it.effect("a notice refetches the watched export exactly once", () =>
      Effect.gen(function* () {
        fetches = 0;
        failing = false;
        quiet = false;
        const play = yield* HtmlPlay.make(ScreenTest, {});
        yield* play.expect(dot).toHaveText("Live");
        expect(fetches).toBe(1);
        yield* TestClock.adjust("1 second");
        yield* TestHost.settle;
        yield* play.expect(dot).toHaveText("Live");
        expect(fetches).toBe(2);
        yield* TestClock.adjust("1 minute");
        yield* TestHost.settle;
        expect(fetches).toBe(2);
      }),
    );

    it.effect("with the stream down, the export is polled once per interval and the dot says so", () =>
      Effect.gen(function* () {
        fetches = 0;
        failing = true;
        quiet = true;
        const play = yield* HtmlPlay.make(ScreenTest, {});
        yield* play.expect(dot).toHaveText("Reconnecting");
        expect(fetches).toBe(1);
        yield* TestClock.adjust(POLL_INTERVAL);
        yield* TestHost.settle;
        expect(fetches).toBe(2);
        yield* TestClock.adjust(POLL_INTERVAL);
        yield* TestHost.settle;
        expect(fetches).toBe(3);
        yield* play.expect(dot).toHaveText("Offline");
        failing = false;
        yield* TestClock.adjust(POLL_INTERVAL);
        yield* TestHost.settle;
        yield* play.expect(dot).toHaveText("Live");
        // The reconnect refetch, and no poll after it.
        const back = fetches;
        expect(back).toBe(4);
        yield* TestClock.adjust("1 minute");
        yield* TestHost.settle;
        expect(fetches).toBe(back);
      }),
    );
  });

  it.effect("a notice from the server's event stream, arriving from outside the host, refetches the export", () =>
    Effect.gen(function* () {
      fetches = 0;
      let send: (() => void) | undefined;
      const server = fakeServer(
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                send = () => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(notice)}\n\n`));
              },
            }),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          ),
      );
      const OverClient = Screen.pipe(
        Component.provide(
          Layer.mergeAll(EnergyQuery.layer, RefetchExports.layer, UpdateFeed.layer.pipe(Layer.provide(server.layer))),
        ),
      );
      const macrotask = Effect.promise(() => new Promise<void>((resume) => setTimeout(resume, 20)));
      const play = yield* HtmlPlay.make(OverClient, {});
      yield* macrotask;
      yield* TestHost.settle;
      yield* play.expect(dot).toHaveText("Live");
      expect(fetches).toBe(1);
      send?.();
      yield* macrotask;
      yield* TestHost.settle;
      expect(fetches).toBe(2);
    }),
  );
});
