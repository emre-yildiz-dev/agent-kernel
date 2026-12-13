/**
 * The energy screen on `TestHost` (story 44, REQ-249, REQ-243, INV-20): the real `EnergyPage` with its real query over
 * `ApiClient`, against a fake server that answers with a real export. A small host stands in for the root, with a
 * button that runs `RefetchExports`, as a notice of the update stream does. The page opens no stream of its own.
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { EnergyPage } from "../src/page/energy.js";
import { RefetchExports } from "../src/refresh.js";
import { emptyEnergyJson, energyJson } from "./energyFixtures.js";
import { fakeServer, json, type Seen } from "./support/fakeServer.js";

/** What the fake server knows; tests flip the fields between steps. */
type World = { fails: boolean; body: unknown };

const answer =
  (world: World) =>
  (seen: Seen): Response =>
    seen.path === "/api/exports/energy"
      ? world.fails
        ? new Response("boom", { status: 500 })
        : json(200, world.body)
      : json(404, {});

const HostMessage = UiSchema.TaggedEnum({ ClickedRefetch: {} });

const Host = Html.component({ name: "EnergyHost", model: Schema.Null, message: HostMessage }).make({
  init: () => null,
  update: { ClickedRefetch: ($) => $.run(RefetchExports.make()) },
  view: (h) =>
    h.div.children(
      h.button.attr("type", "button").on("click", HostMessage.ClickedRefetch()).children("Refetch the exports"),
      EnergyPage(h, { key: "energy", props: { anchorDate: "2026-12-01" } }),
    ),
});

const run = <A, E>(
  world: World,
  body: (
    play: HtmlPlay.HtmlPlay<unknown, unknown, never, unknown>,
    seen: ReadonlyArray<Seen>,
  ) => Effect.Effect<A, E, TestHost.TestHost>,
) => {
  const server = fakeServer(answer(world));
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Host, {});
    return yield* body(play as never, server.seen);
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(server.layer, RefetchExports.layer).pipe(Layer.provideMerge(TestHost.layer()))),
  );
};

const reads = (seen: ReadonlyArray<Seen>) => seen.filter((s) => s.path === "/api/exports/energy");
const dayRows = (play: HtmlPlay.HtmlPlay<unknown, unknown, never, unknown>) =>
  Locator.all(play.root.get(Locator.attr("data-card", "energy-days")), Locator.tag("tr")).length - 1;

describe("the energy screen (REQ-249)", () => {
  it.effect("reads the export once from working day 0; filters keep the matching rows and draw the line", () =>
    run({ fails: false, body: energyJson }, (play, seen) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role("heading", { name: "Energy per decision" })).toExist();
        yield* play.expect(Locator.attr("data-card", "energy-days")).toExist();
        expect(reads(seen).map((s) => `${s.method} ${s.search}`)).toEqual(["GET ?fromDay=0"]);
        expect(dayRows(play)).toBe(energyJson.perDecision.length);
        yield* play.expect(Locator.attr("data-line", "not-drawn")).toExist();

        yield* play.change(HtmlLocator.label("Kind"), "fuel");
        yield* play.change(HtmlLocator.label("Level"), "teacher");
        yield* play.change(HtmlLocator.label("Purpose"), "live");
        expect(dayRows(play)).toBe(3);
        yield* play.expect(Locator.attr("data-line", "not-drawn")).toBeAbsent();
        yield* play
          .expect(HtmlLocator.role("img", { name: /^Energy by working day, micro-USD: working day 1, 9\.149;/ }))
          .toExist();
        // Filtering is the view's: no second read.
        expect(reads(seen)).toHaveLength(1);
      }),
    ),
  );

  it.effect("could not load: a banner; Try again reads again and shows the rows", () => {
    const world: World = { fails: true, body: energyJson };
    return run(world, (play, seen) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role("alert")).toHaveText(/Energy could not be loaded\./);
        world.fails = false;
        yield* play.click(HtmlLocator.role("button", { name: "Try again" }));
        yield* play.expect(Locator.attr("data-card", "energy-days")).toExist();
        yield* play.expect(HtmlLocator.role("alert")).toBeAbsent();
        expect(reads(seen)).toHaveLength(2);
      }),
    );
  });

  it.effect("an empty export shows the empty state; a notice's refetch reads again and shows the rows", () => {
    const world: World = { fails: false, body: emptyEnergyJson };
    return run(world, (play, seen) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role("heading", { name: "No decisions in this range." })).toExist();
        world.body = energyJson;
        yield* play.click(HtmlLocator.role("button", { name: "Refetch the exports" }));
        yield* play.expect(Locator.attr("data-card", "energy-days")).toExist();
        yield* play.expect(HtmlLocator.role("heading", { name: "No decisions in this range." })).toBeAbsent();
        expect(reads(seen)).toHaveLength(2);
      }),
    );
  });
});
