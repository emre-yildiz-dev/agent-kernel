/**
 * Cost on `TestHost` (story 45, REQ-243, REQ-250, REQ-479, INV-9, INV-20): the real `CostPage` with its real queries
 * over `ApiClient`, against a small local fake of the server that records each request's query string too (the shared
 * `fakeServer` records the path only). A host draws the page with the session's anchor date and working day 13, and
 * has a button that runs `RefetchExports`, as a notice of the root's update stream does.
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { ApiClient } from "../src/api/client.js";
import { CostPage } from "../src/page/cost.js";
import { RefetchExports } from "../src/refresh.js";
import { workingDayText } from "../src/ui/workingDay.js";
import {
  costJson,
  emptyCostJson,
  emptyEnergyJson,
  energyJson,
  JOB,
  listPriceCostJson,
  mixedBasisCostJson,
  NO_END_CALL,
  NO_USAGE_CALL,
  PRICES,
  QUESTION,
  STOPPED_RUN,
} from "./costFixtures.js";

const ANCHOR = "2026-11-26";
const BASE = "http://kernel.test";

type Seen = Readonly<{ path: string; search: string }>;

/** What the fake knows; tests flip the fields between steps. */
type World = { cost: unknown; energy: unknown; costFails: boolean };

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const answer = (world: World, seen: Seen): Response => {
  if (seen.path === "/api/exports/cost") {
    return world.costFails ? new Response("boom", { status: 500 }) : json(200, world.cost);
  }
  if (seen.path === "/api/exports/energy") return json(200, world.energy);
  return json(404, {});
};

/** An `ApiClient` over a fake `HttpClient` that records the path and the query string of each request. */
const localServer = (world: World) => {
  const seen: Array<Seen> = [];
  const httpClient = Layer.succeed(HttpClient.HttpClient)(
    HttpClient.make((request, url) =>
      Effect.sync(() => {
        const entry = { path: url.pathname, search: url.search };
        seen.push(entry);
        return HttpClientResponse.fromWeb(request, answer(world, entry));
      }),
    ),
  );
  return { seen, layer: ApiClient.layerHttpClient({ baseUrl: BASE }).pipe(Layer.provide(httpClient)) };
};

const HostMessage = UiSchema.TaggedEnum({ ClickedRefetch: {}, ClickedAdvance: {} });

/** The root's part: the session's working day (13 at first; "Advance the day" moves it, as a day advance does). */
const Host = Html.component({
  name: "CostHost",
  props: Schema.Struct({}),
  model: Schema.Struct({ workingDay: Schema.Int }),
  message: HostMessage,
}).make({
  init: () => ({ workingDay: 13 }),
  update: {
    ClickedRefetch: ($) => $.run(RefetchExports.make()),
    ClickedAdvance: ($) => $.evolve({ workingDay: $.model.workingDay + 1 }),
  },
  view: (h, model) =>
    h.div.children(
      h.button.attr("type", "button").on("click", HostMessage.ClickedRefetch()).children("Refetch the exports"),
      h.button.attr("type", "button").on("click", HostMessage.ClickedAdvance()).children("Advance the day"),
      CostPage(h, { key: "cost", props: { anchorDate: ANCHOR, workingDay: model.workingDay } }),
    ),
});

type Play = HtmlPlay.HtmlPlay<unknown, unknown, never, unknown>;

const run = <A, E>(
  world: World,
  body: (play: Play, seen: ReadonlyArray<Seen>) => Effect.Effect<A, E, TestHost.TestHost>,
) => {
  const server = localServer(world);
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Host, {});
    return yield* body(play as never, server.seen);
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(server.layer, RefetchExports.layer).pipe(Layer.provideMerge(TestHost.layer()))),
  );
};

const full = (): World => ({ cost: costJson, energy: energyJson, costFails: false });

const requestsOf = (seen: ReadonlyArray<Seen>, path: string) =>
  seen.filter((s) => s.path === path).map((s) => s.search);

const element = (play: Play, locator: Locator.Locator) => play.root.get(locator) as TestHost.TestElement;

const classes = (node: TestHost.TestNode) =>
  node._tag === "Element" ? (node.attrs.class ?? "").split(" ") : ([] as ReadonlyArray<string>);

const rowsOf = (card: TestHost.TestElement) =>
  Locator.all(
    Locator.all(card, Locator.tag("tbody"))[0] as TestHost.TestNode,
    Locator.tag("tr"),
  ) as ReadonlyArray<TestHost.TestElement>;

const cellsOf = (row: TestHost.TestElement) =>
  Locator.all(row, Locator.tag("td")) as ReadonlyArray<TestHost.TestElement>;

const daySelect = HtmlLocator.label("Working day");

describe("Cost, a day with calls (REQ-250)", () => {
  it.effect("the cards in the mockup's order, each number with its mark, and both requests for day 13", () =>
    run(full(), (play, seen) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.attr("data-card", "price-list")).toExist();
        // Both exports, for the session's working day.
        expect(requestsOf(seen, "/api/exports/cost")).toEqual(["?fromDay=13&toDay=13"]);
        expect(requestsOf(seen, "/api/exports/energy")).toEqual(["?fromDay=13&toDay=13"]);

        // Regions in order: head (select, lede), calls and runs, analyst questions, budget stops, no report, prices.
        const thread = element(play, Locator.className("thread"));
        const order = ["view-head", "cost-table", "questions", "budget-stops", "no-report", "price-list"].map((name) =>
          Locator.elements(thread).findIndex(
            (node) => classes(node).includes(name) || (node._tag === "Element" && node.attrs["data-card"] === name),
          ),
        );
        expect(order.every((index) => index >= 0)).toBe(true);
        expect([...order].sort((a, b) => a - b)).toEqual(order);
        yield* play
          .expect(Locator.text("Every call is metered by the kernel. A run never sees these numbers."))
          .toExist();

        // The calls-and-runs table: one row per sent row, no total row (the export sends none).
        const table = element(play, Locator.attr("data-card", "cost-table"));
        expect(Locator.textOf(table)).toContain(`Calls and runs, working day 13`);
        // The head says the day once; its meta is the date alone.
        const head = Locator.textOf(Locator.all(table, Locator.className("card-head"))[0] as TestHost.TestNode);
        expect(head).toBe(
          `Calls and runs, working day 13${workingDayText(ANCHOR, 13).slice("working day 13, ".length)}`,
        );
        expect(Locator.all(table, Locator.tag("tfoot"))).toHaveLength(0);
        const rows = rowsOf(table);
        expect(rows).toHaveLength(4);
        const [reader, shadow, noReport, scoring] = rows.map(cellsOf);
        expect(reader?.map((cell) => Locator.textOf(cell))).toEqual([
          "reader",
          "student",
          "student-13on scripted",
          "372",
          "376",
          "691.380",
          "78.865",
          "151.026",
          "1",
          "0",
        ]);
        expect(Locator.textOf(shadow?.[0] as TestHost.TestNode)).toBe("chooser shadow");
        // Every number of the first row wears the label it was sent with.
        const marks = (cells: ReadonlyArray<TestHost.TestElement> | undefined) =>
          (cells ?? []).map((cell) => {
            const mark = Locator.all(cell, Locator.className("trust"))[0] as TestHost.TestElement | undefined;
            return mark?.attrs["data-trust"] ?? null;
          });
        expect(marks(reader)).toEqual([
          null,
          null,
          null,
          "counted",
          "counted",
          "estimated",
          "estimated",
          "converted",
          "counted",
          "counted",
        ]);

        // INV-9: a row with no tokens and no cost shows them absent, never 0.
        const absent = (noReport ?? []).filter((cell) => Locator.all(cell, Locator.className("none")).length > 0);
        expect(absent.map((cell) => Locator.textOf(cell))).toEqual(["not reported", "not reported", "not reported"]);
        expect(marks(noReport).slice(3)).toEqual(["counted", "counted", null, null, null, "counted", "counted"]);

        // The scoring model: level none, and its runs and budget stops are not a run.
        const scoringCells = scoring ?? [];
        const level = Locator.all(scoringCells[1] as TestHost.TestNode, Locator.className("level"))[0];
        expect((level as TestHost.TestElement).attrs["data-level"]).toBe("none");
        expect(Locator.textOf(scoringCells[1] as TestHost.TestNode)).toBe("none");
        expect(Locator.textOf(scoringCells[3] as TestHost.TestNode)).toBe("not a run");
        expect(Locator.textOf(scoringCells[8] as TestHost.TestNode)).toBe("not a run");
        // A sent 0 keeps its mark.
        expect(Locator.textOf(scoringCells[6] as TestHost.TestNode)).toBe("0");
        expect(marks(scoring)[6]).toBe("estimated");

        // The legend names the labels used and the price list.
        const legend = Locator.textOf(Locator.all(table, Locator.className("legend"))[0] as TestHost.TestNode);
        expect(legend).toContain("counted by the kernel");
        expect(legend).toContain("estimated");
        expect(legend).toContain("converted, price list 01a26cee…00e1");

        // The analyst's questions: one row per question as sent, with its date and its marked cost; no sum.
        const questions = element(play, Locator.attr("data-card", "questions"));
        const [question] = rowsOf(questions).map(cellsOf);
        expect(question?.map((cell) => Locator.textOf(cell))).toEqual([
          "01a26cee…0040",
          workingDayText(ANCHOR, 13),
          "8.940",
        ]);
        expect(marks(question)[2]).toBe("converted");
        expect(Locator.all(questions, Locator.tag("tfoot"))).toHaveLength(0);
        // Its legend sits in the card's foot.
        const questionsLegend = Locator.all(questions, Locator.className("legend"))[0] as TestHost.TestElement;
        expect(
          Locator.all(questions, Locator.className("card-foot")).some((foot) =>
            Locator.all(foot, Locator.className("legend")).includes(questionsLegend),
          ),
        ).toBe(true);
        expect(QUESTION.endsWith("0040")).toBe(true);

        // Budget stops: run, identity and level, model, working day with its date, start UTC, job link.
        const stops = element(play, Locator.attr("data-card", "budget-stops"));
        const [stop] = rowsOf(stops).map(cellsOf);
        expect(stop?.map((cell) => Locator.textOf(cell))).toEqual([
          "01a26cee…0020",
          "reader, student level",
          "student-13 on scripted",
          workingDayText(ANCHOR, 13),
          "14 Dec 2026, 07:12:48 UTC",
          "01a26cee…0010",
        ]);
        expect(STOPPED_RUN.endsWith("0020")).toBe(true);
        const link = Locator.all(stops, Locator.tag("a"))[0] as TestHost.TestElement;
        expect(link.attrs.href).toBe(`/console/trace/${JOB}`);

        // Calls without a provider report: the chip says why; a call with no job says so.
        const unreported = element(play, Locator.attr("data-card", "no-report"));
        const calls = rowsOf(unreported).map(cellsOf);
        expect(calls.map((cells) => Locator.textOf(cells[0] as TestHost.TestNode))).toEqual([
          `${NO_END_CALL.slice(0, 8)}…${NO_END_CALL.slice(-4)} no end event`,
          `${NO_USAGE_CALL.slice(0, 8)}…${NO_USAGE_CALL.slice(-4)} no usage in the response`,
        ]);
        expect(Locator.textOf(calls[1]?.[5] as TestHost.TestNode)).toBe("no job");

        // The price lists, named by version id.
        const prices = element(play, Locator.attr("data-card", "price-list"));
        expect(Locator.textOf(prices)).toBe(`Price listsEvery cost above was converted through price list ${PRICES}.`);
      }),
    ),
  );
});

describe("Cost, the money basis (story 63, REQ-592)", () => {
  const callsTable = (play: Play) => element(play, Locator.attr("data-card", "cost-table"));
  const legendOfCard = (card: TestHost.TestElement) =>
    Locator.textOf(Locator.all(card, Locator.className("legend"))[0] as TestHost.TestNode);
  /** The `title` of the cost cell's mark in each row (column 8); `undefined` where the cost is not reported. */
  const costTitles = (card: TestHost.TestElement) =>
    rowsOf(card).map((row) => {
      const mark = Locator.all(cellsOf(row)[7] as TestHost.TestNode, Locator.className("trust"))[0] as
        | TestHost.TestElement
        | undefined;
      return mark?.attrs.title;
    });
  const allTitles = (play: Play) =>
    (
      Locator.all(
        element(play, Locator.className("thread")),
        Locator.className("trust"),
      ) as ReadonlyArray<TestHost.TestElement>
    ).map((mark) => mark.attrs.title ?? "");

  it.effect("every cost list-price equivalent: the legend and each cost's title say so", () =>
    run({ ...full(), cost: listPriceCostJson }, (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.attr("data-card", "cost-table")).toExist();
        const table = callsTable(play);
        const legend = legendOfCard(table);
        expect(legend).toContain("converted, price list 01a26cee…00e1, list-price equivalent: subscription");
        expect(legend).not.toContain("includes list-price equivalent");
        expect(costTitles(table)).toEqual([
          `converted, price list ${PRICES}, list-price equivalent: subscription`,
          `converted, price list ${PRICES}, list-price equivalent: subscription`,
          undefined,
          `converted, price list ${PRICES}, list-price equivalent: subscription`,
        ]);
      }),
    ),
  );

  it.effect(
    "list-price equivalent and billed costs: the legend says it includes list-price equivalent; each cell its own basis",
    () =>
      run({ ...full(), cost: mixedBasisCostJson }, (play) =>
        Effect.gen(function* () {
          yield* play.expect(Locator.attr("data-card", "cost-table")).toExist();
          const table = callsTable(play);
          expect(legendOfCard(table)).toContain(
            "converted, price list 01a26cee…00e1, includes list-price equivalent: subscription",
          );
          // Each cost says its own basis; the billed one says none.
          expect(costTitles(table)).toEqual([
            `converted, price list ${PRICES}, list-price equivalent: subscription`,
            `converted, price list ${PRICES}`,
            undefined,
            `converted, price list ${PRICES}`,
          ]);
        }),
      ),
  );

  it.effect("billed costs only: no basis in any legend or any mark's title", () =>
    run(full(), (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.attr("data-card", "price-list")).toExist();
        const thread = element(play, Locator.className("thread"));
        expect(Locator.textOf(thread)).not.toContain("subscription");
        const titles = allTitles(play);
        expect(titles).toContain(`converted, price list ${PRICES}`);
        expect(titles.filter((title) => title.includes("subscription"))).toEqual([]);
      }),
    ),
  );
});

describe("Cost, the session's working day", () => {
  it.effect("an unchosen page follows a day advance; a chosen day stays", () =>
    run(full(), (play, seen) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.attr("data-card", "cost-table")).toExist();
        yield* play.click("Advance the day");
        yield* play.expect(daySelect).toHaveValue("14");
        expect(requestsOf(seen, "/api/exports/cost").at(-1)).toBe("?fromDay=14&toDay=14");
        expect(requestsOf(seen, "/api/exports/energy").at(-1)).toBe("?fromDay=14&toDay=14");
        yield* play.change(daySelect, "10");
        yield* play.click("Advance the day");
        yield* play.expect(daySelect).toHaveValue("10");
        expect(requestsOf(seen, "/api/exports/cost").at(-1)).toBe("?fromDay=10&toDay=10");
      }),
    ),
  );
});

describe("Cost, the states (REQ-243)", () => {
  it.effect("an empty day: No calls in this range.; the select still works and asks both again", () =>
    run({ cost: emptyCostJson, energy: emptyEnergyJson, costFails: false }, (play, seen) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role("heading", { name: "No calls in this range." })).toExist();
        yield* play.expect(Locator.attr("data-card", "cost-table")).toBeAbsent();
        yield* play.expect(daySelect).toHaveValue("13");
        yield* play.change(daySelect, "12");
        yield* play.expect(daySelect).toHaveValue("12");
        yield* play.expect(HtmlLocator.role("heading", { name: "No calls in this range." })).toExist();
        expect(requestsOf(seen, "/api/exports/cost")).toEqual(["?fromDay=13&toDay=13", "?fromDay=12&toDay=12"]);
        expect(requestsOf(seen, "/api/exports/energy")).toEqual(["?fromDay=13&toDay=13", "?fromDay=12&toDay=12"]);
      }),
    ),
  );

  it.effect("the select offers day 13 down to 1, newest first, each with its date", () =>
    run(full(), (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.attr("data-card", "cost-table")).toExist();
        const select = element(play, daySelect);
        const options = Locator.all(select, Locator.tag("option")) as ReadonlyArray<TestHost.TestElement>;
        expect(options.map((option) => option.attrs.value)).toEqual(
          Array.from({ length: 13 }, (_, index) => String(13 - index)),
        );
        const first = workingDayText(ANCHOR, 13);
        expect(Locator.textOf(options[0] as TestHost.TestNode)).toBe(
          `${first.charAt(0).toUpperCase()}${first.slice(1)}`,
        );
      }),
    ),
  );

  it.effect("a day change sends both requests again for that day and shows its rows", () => {
    const world = full();
    return run(world, (play, seen) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.attr("data-card", "cost-table")).toExist();
        world.cost = emptyCostJson;
        world.energy = emptyEnergyJson;
        yield* play.change(daySelect, "9");
        yield* play.expect(HtmlLocator.role("heading", { name: "No calls in this range." })).toExist();
        expect(requestsOf(seen, "/api/exports/cost")).toEqual(["?fromDay=13&toDay=13", "?fromDay=9&toDay=9"]);
        expect(requestsOf(seen, "/api/exports/energy")).toEqual(["?fromDay=13&toDay=13", "?fromDay=9&toDay=9"]);
        // The root's update stream refetches the open day's exports.
        yield* play.click("Refetch the exports");
        expect(requestsOf(seen, "/api/exports/cost").at(-1)).toBe("?fromDay=9&toDay=9");
      }),
    );
  });

  it.effect("the server fails: Cost could not be loaded., with Try again; Try again refetches", () => {
    const world = { ...full(), costFails: true };
    return run(world, (play, seen) =>
      Effect.gen(function* () {
        const alert = HtmlLocator.role("alert");
        yield* play.expect(alert).toHaveText(/Cost could not be loaded\./);
        yield* play.expect(daySelect).toExist();
        world.costFails = false;
        yield* play.click(HtmlLocator.role("button", { name: "Try again" }));
        yield* play.expect(Locator.attr("data-card", "cost-table")).toExist();
        yield* play.expect(alert).toBeAbsent();
        expect(requestsOf(seen, "/api/exports/cost")).toHaveLength(2);
      }),
    );
  });
});
