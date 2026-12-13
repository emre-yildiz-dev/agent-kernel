/**
 * Memory on `TestHost` (story 61, REQ-241, REQ-243, REQ-253, INV-16, INV-20): the real `MemoryPage` with its real
 * query over `ApiClient`, against a fake server that answers with encoded exports. A small host draws the page with
 * the role and run of the route, and has a button that runs `RefetchExports`, as a notice of the update stream does.
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { Router, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator, TestHost, type TestHost as TestHostNs } from "effect/ui/testing";
import { MemoryExport } from "../src/page/memory/queries.js";
import { MemoryPage } from "../src/page/memory.js";
import { RefetchExports } from "../src/refresh.js";
import { AppRoute } from "../src/routes.js";
import {
  emptyMemoryJson,
  KIND_GIFT,
  KIND_MEAL,
  MERGE,
  memoryJson,
  memoryWithRunJson,
  ORIGINAL_A,
  ORIGINAL_B,
  PRECEDENT_A,
  PRECEDENT_B,
  PRODUCER_RUN,
  PROPOSAL_A,
  precedentA,
  QUESTION,
  REVIEWER,
  RUN,
} from "./memoryFixtures.js";
import { accounts, makeServer, runApp } from "./support/appWorld.js";
import { fakeServer, json, type Seen } from "./support/fakeServer.js";

/** What the fake server knows; tests flip the fields between steps. */
type World = {
  memory: unknown;
  /** The answer to a read that names a run: the export with its input, or a 404. */
  run: "known" | "unknown";
};

const answer =
  (world: World) =>
  (seen: Seen): Response => {
    if (seen.method === "GET" && seen.path === "/api/exports/memory") {
      if (seen.search === "") return json(200, world.memory);
      if (world.run === "unknown") return json(404, { _tag: "NotVisible" });
      return json(200, memoryWithRunJson());
    }
    return json(404, {});
  };

const HostMessage = UiSchema.TaggedEnum({ ClickedRefetch: {} });

const hostOf = (props: { readonly role: "finance" | "operator"; readonly runId?: string }) =>
  Html.component({ name: "MemoryHost", model: Schema.Struct({}), message: HostMessage }).make({
    init: () => ({}),
    update: { ClickedRefetch: ($) => $.run(RefetchExports.make()) },
    view: (h) =>
      h.div.children(
        h.button.attr("type", "button").on("click", HostMessage.ClickedRefetch()).children("Refetch the exports"),
        h.div.class("view").children(MemoryPage(h, { key: "memory", props })),
      ),
  });

type Play = HtmlPlay.HtmlPlay<unknown, unknown, never, unknown>;

const run = <A, E>(
  world: World,
  props: { readonly role: "finance" | "operator"; readonly runId?: string },
  body: (play: Play, seen: ReadonlyArray<Seen>) => Effect.Effect<A, E, TestHost.TestHost>,
) => {
  const server = fakeServer(answer(world));
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(hostOf(props), {});
    return yield* body(play as never, server.seen);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(server.layer, RefetchExports.layer, Router.memory({ routes: AppRoute, url: "/" })).pipe(
        Layer.provideMerge(TestHost.layer()),
      ),
    ),
  );
};

const requests = (seen: ReadonlyArray<Seen>) => seen.map((s) => `${s.method} ${s.path}${s.search}`);

/** Every attribute value and text of the tree, as one string: what the screen shows or carries. */
const everythingShown = (node: TestHostNs.TestNode): string => {
  if (node._tag !== "Element") return Locator.textOf(node);
  const attrs = Object.values(node.attrs).map(String).join(" ");
  return `${attrs} ${node.children.map(everythingShown).join(" ")}`;
};

const shown = (play: Play) => everythingShown(play.root.get(Locator.className("view")) as TestHostNs.TestNode);

const ok = (memory: unknown = memoryJson()): World => ({ memory, run: "known" });
const operator = { role: "operator" } as const;
const finance = { role: "finance" } as const;
/** The sections switch: plain buttons in `nav.sections`, the open one pressed. */
const sections = Locator.inside(Locator.className("sections"), Locator.tag("button"));
const section = (name: string) => Locator.inside(Locator.className("sections"), HtmlLocator.role("button", { name }));
const layer = (kind: string) => Locator.inside(Locator.attr("data-card", "layer"), Locator.text(kind));

describe("the fixtures", () => {
  it("decode with the API's own closed Schema", () => {
    const decode = Schema.decodeUnknownSync(Schema.toCodecJson(MemoryExport), {
      onExcessProperty: "error",
    });
    for (const exported of [memoryJson(), memoryWithRunJson(), emptyMemoryJson()]) decode(exported);
  });
});

describe("Memory (REQ-253)", () => {
  it.effect("operator: five sections; a card per kind with its meter as sent; the entries of each kind", () =>
    run(ok(), operator, (play, seen) =>
      Effect.gen(function* () {
        yield* play.expect(layer(KIND_MEAL)).toExist();
        yield* play.expect(sections).toHaveCount(5);
        yield* play.expect(section("Precedents")).toHaveAttribute("aria-pressed", "true");
        yield* play.expect(section("A run's input")).toExist();
        const meters = Locator.all(play.root.get(Locator.className("view")), HtmlLocator.role("meter"));
        expect(meters.map((m) => Locator.textOf(m))).toEqual([
          "Entries in this layer3counted of 20counted",
          "Entries in this layer20counted of 20counted",
        ]);
        // The full layer says so; the other does not.
        yield* play.expect(Locator.text("Full")).toHaveCount(1);
        expect(shown(play)).toContain("At capacity. The kernel refuses the next precedent");
        // The waiting proposal is named under its kind and not counted.
        expect(shown(play)).toContain("awaits finance's review. It is not in memory and is not counted here.");
        const all = shown(play);
        for (const value of [PRECEDENT_A, PRECEDENT_B, PROPOSAL_A, PRODUCER_RUN, REVIEWER, KIND_GIFT]) {
          expect(all).toContain(value);
        }
        expect(all).toContain("A meal receipt that lists alcohol is rejected as a whole.");
        expect(all).toContain("Kernel rule citation-check");
        // In memory since: the version's number, as sent.
        const rows = Locator.all(
          play.root.get(Locator.className("view")),
          Locator.inside(Locator.tag("tbody"), Locator.tag("tr")),
        );
        // The kind's committed merge comes first, with no version cell; then its two precedents.
        expect(
          rows.map((row) => Locator.textOf(row).endsWith("Version 1") || Locator.textOf(row).endsWith("Version 2")),
        ).toEqual([false, true, true]);
        // No run named: one read, without a query; nothing is sent.
        expect(requests(seen)).toEqual(["GET /api/exports/memory"]);
      }),
    ),
  );

  it.effect("the sections switch: Versions, Merges and Archive draw the export's parts; nothing is sent", () =>
    run(ok(), operator, (play, seen) =>
      Effect.gen(function* () {
        yield* play.expect(layer(KIND_MEAL)).toExist();
        yield* play.click(section("Versions"));
        yield* play.expect(section("Versions")).toHaveAttribute("aria-pressed", "true");
        yield* play.expect(Locator.text("1 Dec 2026, 16:20:00 UTC")).toExist();
        yield* play.expect(Locator.text("2 Dec 2026, 09:48:00 UTC")).toExist();
        yield* play.click(section("Merges"));
        yield* play.expect(Locator.text("A service charge is part of the meal.")).toExist();
        expect(shown(play)).toContain(MERGE);
        yield* play.click(section("Archive"));
        yield* play.expect(Locator.text("A tip printed on the receipt is part of the meal.")).toExist();
        expect(shown(play)).toContain(ORIGINAL_A);
        yield* play.click(section("A run's input"));
        yield* play.expect(HtmlLocator.role("heading", { name: "No run chosen" })).toExist();
        expect(seen.every((s) => s.method === "GET")).toBe(true);
        expect(requests(seen)).toEqual(["GET /api/exports/memory"]);
      }),
    ),
  );

  it.effect("a kind of one precedent and one merge (2 of 20): both are rows; no archived original is named", () =>
    run(
      ok(
        memoryJson({
          precedents: [precedentA],
          capacity: [{ kind: KIND_MEAL, used: { value: 2, label: "counted" }, limit: { value: 20, label: "counted" } }],
          proposals: [],
        }),
      ),
      operator,
      (play) =>
        Effect.gen(function* () {
          yield* play.expect(layer(KIND_MEAL)).toExist();
          const rows = Locator.all(
            play.root.get(Locator.className("view")),
            Locator.inside(Locator.tag("tbody"), Locator.tag("tr")),
          );
          expect(rows).toHaveLength(2);
          const [mergeRow, precedentRow] = rows.map((row) => Locator.textOf(row));
          expect(mergeRow).toContain(MERGE);
          expect(mergeRow).toContain("A service charge is part of the meal.");
          expect(precedentRow).toContain(PRECEDENT_A);
          const all = shown(play);
          for (const original of [ORIGINAL_A, ORIGINAL_B]) expect(all).not.toContain(original);
          // "See the merge" opens the Merges section.
          yield* play.click(HtmlLocator.role("button", { name: "See the merge" }));
          yield* play.expect(section("Merges")).toHaveAttribute("aria-pressed", "true");
          yield* play.expect(HtmlLocator.role("heading", { name: `Merged entry ${MERGE}` })).toExist();
        }),
    ),
  );

  it.effect("Hide entries hides a kind's table, Show entries brings it back", () =>
    run(ok(), operator, (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text(precedentA.precedent.ruling)).toExist();
        yield* play.click(HtmlLocator.role("button", { name: "Hide entries" }));
        yield* play.expect(Locator.text(precedentA.precedent.ruling)).toBeAbsent();
        yield* play
          .expect(HtmlLocator.role("button", { name: "Show entries" }))
          .toHaveAttribute("aria-expanded", "false");
        yield* play.click(HtmlLocator.role("button", { name: "Show entries" }));
        yield* play.expect(Locator.text(precedentA.precedent.ruling)).toExist();
      }),
    ),
  );

  it.effect("operator with a run: A run's input opens with its identity and input; the read carries the run", () =>
    run(ok(), { role: "operator", runId: RUN }, (play, seen) =>
      Effect.gen(function* () {
        yield* play.expect(section("A run's input")).toHaveAttribute("aria-pressed", "true");
        yield* play.expect(HtmlLocator.role("heading", { name: "Input of one run" })).toExist();
        yield* play.expect(Locator.text("analyst")).toExist();
        const input = play.root.get(Locator.tag("pre"));
        expect(JSON.parse(Locator.textOf(input))).toEqual({
          _tag: "Planning",
          questionId: QUESTION,
          exports: ["jobs", "trace", "memory"],
          budgetLimit: 50_000,
        });
        expect(shown(play)).toContain(RUN);
        expect(requests(seen).sort()).toEqual(["GET /api/exports/memory", `GET /api/exports/memory?runId=${RUN}`]);
      }),
    ),
  );

  it.effect("an unknown run: No run with this id. in its section; the other sections still load", () =>
    run({ ...ok(), run: "unknown" }, { role: "operator", runId: RUN }, (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text("No run with this id.")).toExist();
        yield* play.click(section("Precedents"));
        yield* play.expect(layer(KIND_MEAL)).toExist();
      }),
    ),
  );

  it.effect("a run id that is not one: No run with this id., and no read names it", () =>
    run(ok(), { role: "operator", runId: "not-a-run" }, (play, seen) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text("No run with this id.")).toExist();
        yield* play.click(section("Precedents"));
        yield* play.expect(layer(KIND_MEAL)).toExist();
        expect(requests(seen)).toEqual(["GET /api/exports/memory"]);
      }),
    ),
  );

  it.effect("the export fails: Memory could not be loaded., with Try again that reads again", () => {
    const world = ok({ _tag: "nonsense" });
    return run(world, operator, (play, seen) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role("alert")).toHaveText(/Memory could not be loaded\./);
        // The head and the sections switch stay.
        yield* play.expect(sections).toHaveCount(5);
        world.memory = memoryJson();
        yield* play.click(HtmlLocator.role("button", { name: "Try again" }));
        yield* play.expect(layer(KIND_MEAL)).toExist();
        expect(requests(seen)).toEqual(["GET /api/exports/memory", "GET /api/exports/memory"]);
      }),
    );
  });

  it.effect("no precedents yet: one sentence that says what makes one appear", () =>
    run(ok(emptyMemoryJson()), finance, (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role("heading", { name: "No precedents yet" })).toExist();
      }),
    ),
  );

  it.effect("a refetch draws what the export now sends: no change before it", () => {
    const world = ok();
    return run(world, operator, (play) =>
      Effect.gen(function* () {
        yield* play.expect(layer(KIND_GIFT)).toExist();
        world.memory = memoryJson({ capacity: [memoryJson().capacity[0]] });
        yield* play.expect(layer(KIND_GIFT)).toExist();
        yield* play.click(HtmlLocator.role("button", { name: "Refetch the exports" }));
        yield* play.expect(layer(KIND_GIFT)).toBeAbsent();
      }),
    );
  });
});

const MERGE_B = "01a26cee-76f6-7155-8ce3-4ab4aa32c002";
const ORIGINAL_C = "01a26cee-76f6-7155-8ce3-4ab4aa32b005";
const VERSION_3 = "01a26cee-76f6-7155-8ce3-4ab4aa32d003";

/** The fixture's merge retired in `retiredBy` by a later merge of the same kind, which is live. */
const retiredJson = (retiredBy: string) => {
  const base = memoryJson() as {
    merges: ReadonlyArray<object>;
    versions: ReadonlyArray<object>;
    archive: ReadonlyArray<object>;
  };
  const [merge] = base.merges as ReadonlyArray<{ readonly memoryVersionId: string }>;
  return memoryJson({
    versions: [
      ...base.versions,
      { memoryVersionId: VERSION_3, number: { value: 3, label: "counted" }, at: "2026-12-03T10:00:00.000Z" },
    ],
    merges: [
      { ...merge, retiredMemoryVersionId: retiredBy },
      {
        ...merge,
        distillationId: MERGE_B,
        memoryVersionId: VERSION_3,
        entry: { statements: [{ text: "Service and tips are part of the meal.", sourceIds: [MERGE, ORIGINAL_C] }] },
      },
    ],
    archive: [
      ...base.archive,
      {
        precedentId: ORIGINAL_C,
        kind: KIND_MEAL,
        precedent: { policyRef: "4.2", ruling: "A cover charge is part of the meal." },
        mergeId: MERGE_B,
        memoryVersionId: VERSION_3,
      },
    ],
  });
};

const mergeCards = (play: Play) =>
  Locator.all(play.root.get(Locator.className("view")), Locator.attr("data-card", "merge")).map((card) =>
    Locator.textOf(card),
  );

describe("Memory: a retired merge (story 64, REQ-560)", () => {
  it.effect("the export decodes with the retiring version", () =>
    Effect.sync(() => {
      expect(() => Schema.decodeUnknownSync(MemoryExport)(retiredJson(VERSION_3))).not.toThrow();
    }),
  );

  it.effect("the retired merge's card says Retired and names the version; the live one says Committed", () =>
    run(ok(retiredJson(VERSION_3)), operator, (play) =>
      Effect.gen(function* () {
        yield* play.expect(layer(KIND_MEAL)).toExist();
        yield* play.click(section("Merges"));
        yield* play.expect(HtmlLocator.role("heading", { name: `Merged entry ${MERGE}` })).toExist();
        const [retired, live] = mergeCards(play);
        expect(retired).toContain(MERGE);
        expect(retired).toContain("Retired");
        expect(retired).toContain("Retired in memory version 3");
        expect(retired).not.toContain("Committed");
        expect(live).toContain(MERGE_B);
        expect(live).toContain("Committed");
        expect(live).not.toContain("Retired");
      }),
    ),
  );

  it.effect("the retired merge is no row of its kind's layer; the live merge and the precedents are", () =>
    run(ok(retiredJson(VERSION_3)), operator, (play) =>
      Effect.gen(function* () {
        yield* play.expect(layer(KIND_MEAL)).toExist();
        const rows = Locator.all(
          play.root.get(Locator.className("view")),
          Locator.inside(Locator.tag("tbody"), Locator.tag("tr")),
        ).map((row) => Locator.textOf(row));
        expect(rows.some((row) => row.includes(MERGE_B))).toBe(true);
        expect(rows.some((row) => row.includes(MERGE))).toBe(false);
        expect(rows.some((row) => row.includes(PRECEDENT_A))).toBe(true);
      }),
    ),
  );

  it.effect("a retiring version the export does not list: the card shows its id", () => {
    const unknown = "01a26cee-76f6-7155-8ce3-4ab4aa32d009";
    return run(ok(retiredJson(unknown)), operator, (play) =>
      Effect.gen(function* () {
        yield* play.expect(layer(KIND_MEAL)).toExist();
        yield* play.click(section("Merges"));
        const [retired] = mergeCards(play);
        expect(retired).toContain(`Retired in memory version ${unknown}`);
      }),
    );
  });
});

describe("Memory as finance (REQ-253, INV-16)", () => {
  it.effect("four sections, no run's input; the waiting proposal links to Proposals; no link to the console", () =>
    run(ok(), finance, (play) =>
      Effect.gen(function* () {
        yield* play.expect(layer(KIND_MEAL)).toExist();
        yield* play.expect(sections).toHaveCount(4);
        yield* play.expect(section("A run's input")).toBeAbsent();
        yield* play
          .expect(HtmlLocator.role("link", { name: "Open Proposals" }))
          .toHaveAttribute("href", "/finance/proposals");
        const links = Locator.all(play.root.get(Locator.className("view")), Locator.tag("a"));
        for (const link of links) {
          expect(String((link as TestHostNs.TestElement).attrs.href)).not.toMatch(/^\/console/);
        }
      }),
    ),
  );

  it.effect("finance never names a run: its one request is the export without a query, whatever its props", () =>
    run(ok(), { role: "finance", runId: RUN }, (play, seen) =>
      Effect.gen(function* () {
        yield* play.expect(layer(KIND_MEAL)).toExist();
        yield* play.expect(Locator.tag("pre")).toBeAbsent();
        expect(seen.map((s) => [s.method, s.path, s.search])).toEqual([["GET", "/api/exports/memory", ""]]);
      }),
    ),
  );

  it.effect("rendered text holds only exported values: a planted key fails the read and shows nothing of it", () => {
    const planted = { jobId: "planted-job-0001", decision: "planted-decision-accept" };
    return run(ok(memoryJson({ precedents: [{ ...precedentA, ...planted }] })), finance, (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role("alert")).toHaveText(/Memory could not be loaded\./);
        const all = shown(play);
        for (const value of Object.values(planted)) expect(all).not.toContain(value);
        expect(all).not.toContain(PRECEDENT_A);
      }),
    );
  });

  it.effect("the control: the same precedent without the planted keys is shown", () =>
    run(ok(memoryJson({ precedents: [precedentA] })), finance, (play) =>
      Effect.gen(function* () {
        yield* play.expect(layer(KIND_MEAL)).toExist();
        expect(shown(play)).toContain(PRECEDENT_A);
      }),
    ),
  );

  it.effect("the whole app as finance on Memory: no question form, no composer, no request but reads", () => {
    const server = makeServer({ signedIn: accounts.finance });
    return runApp(server, "/finance/memory", (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role("heading", { name: "Memory" })).toExist();
        yield* play.expect(section("Precedents")).toExist();
        yield* play.expect(Locator.className("ask-form")).toBeAbsent();
        yield* play.expect(Locator.className("composer")).toBeAbsent();
        yield* play.expect(HtmlLocator.role("textbox")).toBeAbsent();
        expect(server.state.requests.filter((request) => !request.startsWith("GET "))).toEqual([]);
        expect(server.state.requests).toContain("GET /api/exports/memory");
      }),
    );
  });

  it.effect("the whole app as operator on /console/memory?runId=: the route opens the run's input", () => {
    const server = makeServer({ signedIn: accounts.operator });
    return runApp(server, `/console/memory?runId=${RUN}`, (play) =>
      Effect.gen(function* () {
        yield* play.expect(section("A run's input")).toHaveAttribute("aria-pressed", "true");
      }),
    );
  });
});
