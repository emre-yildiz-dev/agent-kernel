/**
 * The drill screen on `TestHost` (story 56, REQ-254, REQ-243, INV-20): the real `DrillPage` with its real query over
 * `ApiClient`, against a fake server that answers with a real export. A small host stands in for the root, with a
 * button that runs `RefetchExports`, as a notice of the update stream does. The page opens no stream of its own.
 */
import { describe, expect, it } from "@effect/vitest";
import { type Duration, Effect, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { DrillPage } from "../src/page/drill.js";
import { RefetchExports } from "../src/refresh.js";
import { groupDigits } from "../src/ui/labelledNumber.js";
import { workingDayText } from "../src/ui/workingDay.js";
import {
  ANCHOR,
  done,
  doneJson,
  doneWithOpenDayJson,
  emptyJson,
  evalsJson,
  FUEL,
  JOB_1,
  JOB_2,
  mixedBasisJson,
  PRICE_LIST,
  PUBLISHER,
  quietJson,
  runningJson,
  SIGNER,
  subscriptionJson,
  V12,
} from "./drillFixtures.js";
import { fakeServer, json, type Seen } from "./support/fakeServer.js";

type Play = HtmlPlay.HtmlPlay<unknown, unknown, never, unknown>;

/** What the fake server knows; tests flip the fields between steps. */
type World = {
  fails: boolean;
  body: unknown;
  mode: "live" | "simulation";
  delay?: Duration.Input;
  /** The evals export (story 56, REQ-568); a 500 when `evalsFails`. */
  evals?: unknown;
  evalsFails?: boolean;
};

const answer =
  (world: World) =>
  (seen: Seen): Response =>
    seen.path === "/api/exports/drill"
      ? world.fails
        ? new Response("boom", { status: 500 })
        : json(200, world.body)
      : seen.path === "/api/exports/evals"
        ? world.evalsFails === true
          ? new Response("boom", { status: 500 })
          : json(200, world.evals ?? evalsJson)
        : json(404, {});

const HostMessage = UiSchema.TaggedEnum({ ClickedRefetch: {} });

const hostOf = (mode: "live" | "simulation") =>
  Html.component({ name: "DrillHost", model: Schema.Null, message: HostMessage }).make({
    init: () => null,
    update: { ClickedRefetch: ($) => $.run(RefetchExports.make()) },
    view: (h) =>
      h.div.children(
        h.button.attr("type", "button").on("click", HostMessage.ClickedRefetch()).children("Refetch the exports"),
        DrillPage(h, { key: "drill", props: { anchorDate: ANCHOR, mode } }),
      ),
  });

const run = <A, E>(
  world: World,
  body: (play: Play, seen: ReadonlyArray<Seen>) => Effect.Effect<A, E, TestHost.TestHost>,
) => {
  const server = fakeServer(answer(world), world.delay === undefined ? undefined : { delay: world.delay });
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(hostOf(world.mode), {});
    return yield* body(play as never, server.seen);
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(server.layer, RefetchExports.layer).pipe(Layer.provideMerge(TestHost.layer()))),
  );
};

const reads = (seen: ReadonlyArray<Seen>) => seen.filter((s) => s.path === "/api/exports/drill");

const element = (play: Play, locator: Locator.Locator) => play.root.get(locator) as TestHost.TestElement;

const rowsOf = (card: TestHost.TestElement) =>
  Locator.all(
    Locator.all(card, Locator.tag("tbody"))[0] as TestHost.TestNode,
    Locator.tag("tr"),
  ) as ReadonlyArray<TestHost.TestElement>;

const cellsOf = (row: TestHost.TestElement) =>
  (Locator.all(row, Locator.tag("td")) as ReadonlyArray<TestHost.TestElement>).map((cell) => ({
    text: Locator.textOf(cell),
    mark: (Locator.all(cell, Locator.className("trust"))[0] as TestHost.TestElement | undefined)?.attrs["data-trust"],
  }));

/** The buttons of the page: everything inside its thread, the host's own button left out. */
const pageButtons = (play: Play) => Locator.all(element(play, Locator.className("thread")), Locator.tag("button"));

const beatOrder = (play: Play) =>
  (
    Locator.all(
      element(play, Locator.className("timeline")),
      Locator.className("tl-step"),
    ) as ReadonlyArray<TestHost.TestElement>
  ).map((step) => step.attrs["data-beat"]);

describe("the drill screen, drill done (REQ-254, REQ-243)", () => {
  it.effect("the export's open last day, with nothing recorded, is not shown: the last row shows the demotion", () =>
    run({ fails: false, body: doneWithOpenDayJson, mode: "simulation" }, (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.attr("data-card", "drill-alarm")).toExist();
        for (const card of ["drill-energy", "drill-verdicts"]) {
          const rows = rowsOf(element(play, Locator.attr("data-card", card))).map(cellsOf);
          expect(rows, card).toHaveLength(done.rows.length);
          expect(rows[rows.length - 1]?.[0]?.text, card).toBe(workingDayText(ANCHOR, 11));
        }
        const last =
          rowsOf(element(play, Locator.attr("data-card", "drill-verdicts")))
            .map(cellsOf)
            .at(-1) ?? [];
        expect(last[5]?.text).toBe("fired");
        expect(last[6]?.text).toBe(FUEL);
        yield* play.expect(Locator.className("chip--plain")).toHaveText(`Completed on ${workingDayText(ANCHOR, 11)}`);
      }),
    ),
  );

  it.effect("head, chip and lede, then the five beats in order; every day row in full, as sent", () =>
    run({ fails: false, body: doneJson, mode: "simulation" }, (play, seen) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role("heading", { name: "Incident drill" })).toExist();
        yield* play.expect(Locator.attr("data-card", "drill-alarm")).toExist();
        expect(reads(seen).map((s) => `${s.method} ${s.search}`)).toEqual(["GET "]);

        // The head: title, chip, lede; then the timeline, beats 1 to 5.
        yield* play.expect(Locator.className("chip--plain")).toHaveText(`Completed on ${workingDayText(ANCHOR, 11)}`);
        yield* play.expect(Locator.className("view-lede")).toExist();
        expect(beatOrder(play)).toEqual(["1", "2", "3", "4", "5"]);
        const names = ["drill-seed", "drill-gate", "drill-energy", "drill-verdicts", "drill-alarm"];
        for (const [at, name] of names.entries()) {
          const step = Locator.all(element(play, Locator.className("timeline")), Locator.className("tl-step"))[at];
          expect(Locator.all(step as TestHost.TestNode, Locator.attr("data-card", name))).toHaveLength(1);
        }

        // Beat 1: day 0's judged sample as sent.
        const seed = Locator.textOf(element(play, Locator.attr("data-card", "drill-seed")));
        expect(seed).toContain(workingDayText(ANCHOR, 0));
        expect(seed).toContain("700counted");

        // Beat 2: both versions, each live from its first day.
        const gate = Locator.textOf(element(play, Locator.attr("data-card", "drill-gate")));
        expect(gate).toContain(`live from ${workingDayText(ANCHOR, 0)}`);
        expect(gate).toContain(`live from ${workingDayText(ANCHOR, 6)}`);
        expect(gate.match(/live from/g)).toHaveLength(2);

        // Beat 3: one row per day; energy as sent with its mark; absent energy reads "not reported", never 0.
        const energy = rowsOf(element(play, Locator.attr("data-card", "drill-energy"))).map(cellsOf);
        expect(energy).toHaveLength(done.rows.length);
        expect(energy[0]).toEqual([
          { text: workingDayText(ANCHOR, 0), mark: undefined },
          { text: "260", mark: "counted" },
          { text: "not reported", mark: undefined },
          { text: "01890a5d…8011", mark: undefined },
        ]);
        expect(energy[6]?.[2]).toEqual({ text: "11.057", mark: "converted" });
        expect(energy[7]?.[2]).toEqual({ text: "1.440", mark: "converted" });
        for (const [at, row] of done.rows.entries()) {
          const cells = energy[at] ?? [];
          expect(cells[0]?.text).toBe(workingDayText(ANCHOR, row.workingDay));
          // REQ-564: the day's decisions as sent.
          expect(cells[1]).toEqual({ text: String(row.decisions?.value), mark: "counted" });
          expect(cells[2]?.text).toBe(
            row.energyPerDecision === undefined ? "not reported" : groupDigits(row.energyPerDecision.microUsd),
          );
          expect(cells[2]?.mark).toBe(row.energyPerDecision?.label);
        }
        yield* play
          .expect(
            HtmlLocator.role("img", { name: /^Energy per decision by working day, micro-USD: working day 1, 9\.149;/ }),
          )
          .toExist();

        // Beat 4: every day row's five parts: working day with date, judged, counted errors, alarm, demotion.
        const verdicts = rowsOf(element(play, Locator.attr("data-card", "drill-verdicts"))).map(cellsOf);
        expect(verdicts).toHaveLength(done.rows.length);
        for (const [at, row] of done.rows.entries()) {
          const cells = verdicts[at] ?? [];
          expect(cells[0]?.text).toBe(workingDayText(ANCHOR, row.workingDay));
          expect(cells[1]).toEqual({ text: String(row.judged.value), mark: "counted" });
          expect(cells[2]).toEqual({ text: String(row.countedErrors.value), mark: "counted" });
          // REQ-565: the running totals since the signing day, as sent.
          expect(cells[3]).toEqual({ text: String(row.sinceSigning?.judged.value), mark: "counted" });
          expect(cells[4]).toEqual({ text: String(row.sinceSigning?.countedErrors.value), mark: "counted" });
          expect(cells[5]?.text).toBe(row.alarm ? "fired" : "not fired");
          expect(cells[6]?.text).toBe(row.demoted.length === 0 ? "none" : FUEL);
          expect(cells[7]).toEqual({ text: "1", mark: "counted" });
        }
        yield* play
          .expect(
            HtmlLocator.role("img", {
              name: `Counted errors by working day: ${done.rows.map((r) => `${workingDayText(ANCHOR, r.workingDay)}: ${r.countedErrors.value}`).join("; ")}.`,
            }),
          )
          .toExist();

        // Beat 5: the demoted kind at the close of working day 11, and links to Evals and Agents' settings.
        const alarm = element(play, Locator.attr("data-card", "drill-alarm"));
        expect(alarm.attrs["data-tone"]).toBe("reject");
        expect(Locator.textOf(alarm)).toContain(`day close of ${workingDayText(ANCHOR, 11)}`);
        expect(Locator.textOf(alarm)).toContain(FUEL);
        const links = (Locator.all(alarm, Locator.tag("a")) as ReadonlyArray<TestHost.TestElement>).map(
          (a) => a.attrs.href,
        );
        expect(links).toEqual([
          "/console/evals",
          "/console/settings",
          "/console/settings",
          `/console/trace/${JOB_1}`,
          `/console/trace/${JOB_2}`,
        ]);
        // REQ-566: each overturned job with the version that decided it; REQ-567: the second-operator count.
        const overturned = element(play, Locator.attr("data-check", "overturned"));
        expect(Locator.textOf(overturned)).toContain("01890a5d…8012");
        const settings = element(play, Locator.attr("data-check", "settings"));
        expect(Locator.textOf(settings)).toContain("0counted");
        const jobs = rowsOf(alarm).map(cellsOf);
        expect(jobs.map((cells) => [cells[1]?.text, cells[2]?.text])).toEqual([
          [workingDayText(ANCHOR, 8), "01890a5d…8012"],
          [workingDayText(ANCHOR, 10), "01890a5d…8012"],
        ]);

        // REQ-568: beat 2 shows V12's look and signer from the evals export; V11's row has no look.
        const promotion = element(play, Locator.attr("data-promotion", V12));
        expect(Locator.textOf(promotion)).toContain(FUEL);
        expect(Locator.textOf(promotion)).toContain("437counted");
        expect(Locator.textOf(promotion)).toContain(`${SIGNER.slice(0, 8)}…${SIGNER.slice(-4)}`);
        // REQ-568, REQ-562: the publisher and the day it published, from the evals export's versions.
        expect(Locator.textOf(element(play, Locator.attr("data-publisher", V12)))).toBe(
          `${PUBLISHER.slice(0, 8)}…${PUBLISHER.slice(-4)}, ${workingDayText(ANCHOR, 5)}`,
        );

        // Read-only: no button at all.
        expect(pageButtons(play)).toHaveLength(0);
      }),
    ),
  );
});

/** The energy beat's money cells' titles and its legend's words. */
const energyWords = (play: Play) => {
  const card = element(play, Locator.attr("data-card", "drill-energy"));
  const titles = rowsOf(card).map(
    (row) =>
      (
        Locator.all(Locator.all(row, Locator.tag("td"))[2] as TestHost.TestNode, Locator.className("trust"))[0] as
          | TestHost.TestElement
          | undefined
      )?.attrs.title,
  );
  const legend = Locator.textOf(Locator.all(card, Locator.className("legend"))[0] as TestHost.TestNode);
  return { titles, legend };
};

describe("the drill screen's money basis (story 101, REQ-594)", () => {
  const notional = `converted, price list ${PRICE_LIST}, list-price equivalent: subscription`;

  it.effect("list-price-equivalent energy: the basis beside the price list in each cell title and the legend", () =>
    run({ fails: false, body: subscriptionJson, mode: "simulation" }, (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.attr("data-card", "drill-energy")).toExist();
        const { titles, legend } = energyWords(play);
        expect(titles[0]).toBeUndefined();
        for (const title of titles.slice(1)) expect(title).toBe(notional);
        expect(legend).toContain(notional);
      }),
    ),
  );

  it.effect("billed and notional days: each cell its own basis; the legend says the converted money includes it", () =>
    run({ fails: false, body: mixedBasisJson, mode: "simulation" }, (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.attr("data-card", "drill-energy")).toExist();
        const { titles, legend } = energyWords(play);
        expect(titles[6]).toBe(`converted, price list ${PRICE_LIST}`);
        expect(titles[7]).toBe(notional);
        expect(legend).toContain(`converted, price list ${PRICE_LIST}, includes list-price equivalent: subscription`);
      }),
    ),
  );

  it.effect("billed energy: no basis words in a title or the legend", () =>
    run({ fails: false, body: doneJson, mode: "simulation" }, (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.attr("data-card", "drill-energy")).toExist();
        const { titles, legend } = energyWords(play);
        expect(titles[7]).toBe(`converted, price list ${PRICE_LIST}`);
        expect(legend).not.toContain("list-price equivalent");
      }),
    ),
  );
});

describe("the drill screen's states (REQ-254)", () => {
  it.effect("REQ-568: the evals export could not be read: beat 2 says so in a line, and the drill stays", () =>
    run({ fails: false, body: doneJson, mode: "simulation", evalsFails: true }, (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.attr("data-card", "drill-alarm")).toExist();
        yield* play
          .expect(Locator.attr("data-card", "drill-gate"))
          .toHaveText(/The version's evidence could not be loaded from Evals\./);
        expect(pageButtons(play)).toHaveLength(0);
      }),
    ),
  );

  it.effect("not finished: the quiet card in beat 5 and the chip says no demotion yet", () =>
    run({ fails: false, body: runningJson, mode: "simulation" }, (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.attr("data-card", "drill-alarm")).toHaveText(/The alarm has not fired\./);
        expect(element(play, Locator.attr("data-card", "drill-alarm")).attrs.class).toBe("card card--quiet");
        yield* play
          .expect(Locator.className("chip--plain"))
          .toHaveText(`At ${workingDayText(ANCHOR, 9)}, no demotion yet`);
        expect(beatOrder(play)).toEqual(["1", "2", "3", "4", "5"]);
        // Day 9 is not closed yet.
        const last = rowsOf(element(play, Locator.attr("data-card", "drill-verdicts"))).map(cellsOf)[9];
        expect(last?.[7]?.text).toBe("not closed");
        expect(pageButtons(play)).toHaveLength(0);
      }),
    ),
  );

  for (const [name, body] of [
    ["no row", emptyJson],
    ["every row empty", quietJson],
  ] as const) {
    it.effect(`nothing recorded (${name}): the empty state names the command; a refetch shows the beats`, () => {
      const world: World = { fails: false, body, mode: "simulation" };
      return run(world, (play, seen) =>
        Effect.gen(function* () {
          yield* play.expect(HtmlLocator.role("heading", { name: "No drill has run on this database" })).toExist();
          yield* play
            .expect(Locator.inside(Locator.className("empty"), Locator.className("id")))
            .toHaveText("just drill");
          yield* play.expect(Locator.className("timeline")).toBeAbsent();
          yield* play.expect(Locator.className("chip--plain")).toBeAbsent();
          expect(pageButtons(play)).toHaveLength(0);
          world.body = doneJson;
          yield* play.click(HtmlLocator.role("button", { name: "Refetch the exports" }));
          yield* play.expect(Locator.attr("data-card", "drill-alarm")).toExist();
          expect(reads(seen)).toHaveLength(2);
        }),
      );
    });
  }

  it.effect("a live database: the drill needs a simulation database; nothing is read", () =>
    run({ fails: false, body: doneJson, mode: "live" }, (play, seen) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role("heading", { name: "The drill needs a simulation database" })).toExist();
        yield* play.expect(Locator.text("This database is live.")).toExist();
        yield* play.expect(Locator.className("timeline")).toBeAbsent();
        expect(reads(seen)).toHaveLength(0);
        expect(pageButtons(play)).toHaveLength(0);
      }),
    ),
  );

  it.effect("loading: a skeleton timeline numbered 1 to 5, then the beats", () =>
    run({ fails: false, body: doneJson, mode: "simulation", delay: "1 second" }, (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.label("Loading the drill")).toExist();
        const loading = element(play, HtmlLocator.label("Loading the drill"));
        expect(loading.attrs["aria-busy"]).toBe("true");
        expect(Locator.all(loading, Locator.className("tl-num")).map((n) => Locator.textOf(n))).toEqual([
          "1",
          "2",
          "3",
          "4",
          "5",
        ]);
        expect(Locator.all(loading, Locator.className("skeleton")).length).toBeGreaterThan(0);
        yield* TestClock.adjust("1 second");
        yield* TestHost.settle;
        yield* play.expect(Locator.attr("data-card", "drill-alarm")).toExist();
        yield* play.expect(HtmlLocator.label("Loading the drill")).toBeAbsent();
      }),
    ),
  );

  it.effect("could not load: a banner; Try again, the one button, reads again and shows the beats", () => {
    const world: World = { fails: true, body: doneJson, mode: "simulation" };
    return run(world, (play, seen) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role("alert")).toHaveText(/The drill could not be loaded\./);
        expect(
          (pageButtons(play) as ReadonlyArray<TestHost.TestElement>).map((button) => Locator.textOf(button)),
        ).toEqual(["Try again"]);
        world.fails = false;
        yield* play.click(HtmlLocator.role("button", { name: "Try again" }));
        yield* play.expect(Locator.attr("data-card", "drill-alarm")).toExist();
        yield* play.expect(HtmlLocator.role("alert")).toBeAbsent();
        expect(reads(seen)).toHaveLength(2);
      }),
    );
  });
});
