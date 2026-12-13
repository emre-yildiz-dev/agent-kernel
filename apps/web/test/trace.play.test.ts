/**
 * The run trace on `TestHost` (story 33, REQ-243, REQ-246, REQ-346, INV-20, INV-25): the real `TracePage` with its real
 * queries over `ApiClient`, under `Router.memory`, against a fake server that answers with real exports. A small host
 * stands in for the root: it follows the route and draws the page under one key for both trace routes, as `App` does,
 * and has a button that runs `RefetchExports`, as every notice of the update stream does, and one that runs
 * `RefetchTrace`, as a notice naming the shown job does (story 107).
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { Router, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { RefetchTrace } from "../src/page/trace/queries.js";
import { TracePage } from "../src/page/trace.js";
import { RefetchExports } from "../src/refresh.js";
import { AppRoute } from "../src/routes.js";
import { fakeServer, json, type Seen } from "./support/fakeServer.js";
import { decidedTraceJson, jobsJson, passUpTraceJson } from "./traceFixtures.js";

const PASS_UP = passUpTraceJson.jobId;
const DECIDED = decidedTraceJson.jobId;
const UNKNOWN = "01a26cee-76f6-7155-8ce3-4ab4aa320000";
const BROKEN = "01a26cee-76f6-7155-8ce3-4ab4aa32ffff";
const PASS_UP_IMAGE = jobsJson.rows[0]?.imageIds[0] ?? "";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);

/** What the fake server knows; tests flip the fields between steps. */
type World = { traceFails: boolean; imageFails: boolean; jobsFail?: boolean };

const answer =
  (world: World) =>
  (seen: Seen): Response => {
    if (seen.path === "/api/exports/jobs") return world.jobsFail === true ? json(404, {}) : json(200, jobsJson);
    if (seen.path.startsWith("/api/exports/trace/")) {
      const id = seen.path.slice("/api/exports/trace/".length);
      if (world.traceFails || id === BROKEN) return new Response("boom", { status: 500 });
      if (id === PASS_UP) return json(200, passUpTraceJson);
      if (id === DECIDED) return json(200, decidedTraceJson);
      return json(404, { _tag: "NotVisible" });
    }
    if (seen.path.startsWith("/api/exports/images/")) {
      return world.imageFails
        ? new Response("boom", { status: 500 })
        : new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });
    }
    return json(404, {});
  };

const HostMessage = UiSchema.TaggedEnum({
  ChangedRoute: { route: AppRoute },
  ClickedRefetch: {},
  ClickedRefetchTrace: {},
});

/** The root's part: the route, and one keyed `TracePage` for both trace routes. */
const Host = Html.component({
  name: "TraceHost",
  props: Schema.Struct({ route: AppRoute }),
  model: Schema.Struct({ route: AppRoute }),
  message: HostMessage,
}).make({
  init: ($) => ({ route: $.props.route }),
  update: {
    ChangedRoute: ($, { route }) => $.evolve({ route }),
    ClickedRefetch: ($) => $.run(RefetchExports.make()),
    ClickedRefetchTrace: ($) =>
      $.model.route._tag === "ConsoleTraceJob"
        ? $.run(RefetchTrace.make({ jobId: $.model.route.params.jobId }))
        : $.model,
  },
  subscriptions: ({ model }) => [
    Router.subscription(AppRoute, model.route, (route) => HostMessage.ChangedRoute({ route })),
  ],
  view: (h, model) =>
    h.div.children(
      h.button.attr("type", "button").on("click", HostMessage.ClickedRefetch()).children("Refetch the exports"),
      h.button.attr("type", "button").on("click", HostMessage.ClickedRefetchTrace()).children("Refetch the trace"),
      model.route._tag === "ConsoleTraceJob" || model.route._tag === "ConsoleTrace"
        ? TracePage(h, {
            key: "trace",
            props: {
              ...(model.route._tag === "ConsoleTraceJob" ? { jobId: model.route.params.jobId } : {}),
              anchorDate: "2026-11-26",
              connection: "Live",
            },
          })
        : null,
    ),
});

const run = <A, E>(
  world: World,
  url: string,
  body: (
    play: HtmlPlay.HtmlPlay<unknown, unknown, never, unknown>,
    router: Router.Router,
    seen: ReadonlyArray<Seen>,
  ) => Effect.Effect<A, E, TestHost.TestHost>,
) => {
  const server = fakeServer(answer(world));
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(
      Host.pipe((c) => c),
      Router.props(AppRoute),
    );
    const router = yield* Router.Router;
    return yield* body(play as never, router, server.seen);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        Router.memory({ routes: AppRoute, url }),
        server.layer,
        RefetchExports.layer,
        RefetchTrace.layer,
      ).pipe(Layer.provideMerge(TestHost.layer())),
    ),
  );
};

const paths = (seen: ReadonlyArray<Seen>, prefix: string) => seen.filter((s) => s.path.startsWith(prefix));

const textsOf = (play: HtmlPlay.HtmlPlay<unknown, unknown, never, unknown>, container: string, cls: string) =>
  Locator.all(play.root.get(Locator.className(container)), Locator.className(cls)).map((node) => Locator.textOf(node));

const ok = (): World => ({ traceFails: false, imageFails: false });

describe("the run trace (REQ-246)", () => {
  it.effect(
    "a passed-up job: every record event in append order, the pass-up and the hand-off in the person tone",
    () =>
      run(ok(), `/console/trace/${PASS_UP}`, (play) =>
        Effect.gen(function* () {
          yield* play.expect(HtmlLocator.role("heading", { name: /^Job / })).toExist();
          // Nothing dropped or reordered.
          expect(textsOf(play, "timeline", "event")).toEqual(passUpTraceJson.entries.map((entry) => entry.event));
          // Regions in the mockup's order: rail, header, walk card (story 107), summary card, timeline.
          const view = play.root.get(Locator.className("split")) as TestHost.TestElement;
          const regions = ["rail", "view-head", "walk", "job-summary", "timeline"].map((cls) =>
            Locator.elements(view).findIndex(
              (node) =>
                node._tag === "Element" &&
                ((node.attrs.class ?? "").split(" ").includes(cls) || node.attrs["data-card"] === cls),
            ),
          );
          expect(regions.every((at) => at >= 0)).toBe(true);
          expect([...regions].sort((a, b) => a - b)).toEqual(regions);

          const passUp = play.root.get(Locator.attr("data-card", "pass-up")) as TestHost.TestElement;
          expect(passUp.attrs["data-tone"]).toBe("person");
          expect(Locator.textOf(passUp)).toContain("Trigger: the field check failed.");
          const handOff = Locator.all(
            play.root.get(Locator.className("timeline")),
            Locator.and(Locator.attr("data-card", "exit"), Locator.attr("data-tone", "person")),
          );
          expect(handOff.map((node) => Locator.textOf(node).includes("Exit: handed off to a person"))).toEqual([true]);
          // Both runs with their level marks.
          const runs = Locator.all(play.root.get(Locator.className("timeline")), Locator.attr("data-card", "run"));
          expect(
            runs.map((run) =>
              Locator.all(run, Locator.className("level")).map(
                (mark) => (mark as TestHost.TestElement).attrs["data-level"],
              ),
            ),
          ).toEqual([["student"], ["teacher"]]);
          // The walk card in place of the route line: the field check failed at both levels.
          const field = play.root.get(
            Locator.and(Locator.className("walk-node"), Locator.attr("data-box", "field-check")),
          ) as TestHost.TestElement;
          expect(field.attrs["data-state"]).toBe("failed");
          expect(field.attrs["aria-label"]).toBe(
            "Step 4 Field check, amount and date, model call: Failed (student, failed; teacher, failed)",
          );
        }),
      ),
  );

  it.effect("each metered number shows the label it was sent with, and a legend sits under each table", () =>
    run(ok(), `/console/trace/${PASS_UP}`, (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role("heading", { name: /^Job / })).toExist();
        const timeline = play.root.get(Locator.className("timeline"));
        // Five metered calls: tokens in, tokens out, cost each.
        const marks = Locator.all(timeline, Locator.and(Locator.className("trust"), Locator.attr("role", "img")));
        const labels = marks.map((node) => (node as TestHost.TestElement).attrs["data-trust"]);
        expect(labels.filter((label) => label === "estimated")).toHaveLength(10);
        expect(labels.filter((label) => label === "converted")).toHaveLength(5);
        const costs = Locator.all(timeline, Locator.className("num"))
          .map((node) => Locator.textOf(node))
          .filter((text) => ["3", "78", "6", "936"].includes(text));
        expect(costs).toEqual(["3", "78", "6", "936", "6"]);
        const tables = Locator.all(timeline, Locator.className("tbl-wrap"));
        const legends = Locator.all(timeline, Locator.className("legend"));
        expect(tables).toHaveLength(5);
        expect(legends).toHaveLength(5);
        expect(Locator.textOf(legends[0] as TestHost.TestNode)).toContain("estimated");
        expect(Locator.textOf(legends[0] as TestHost.TestNode)).toContain("converted, price list 01a26cee…ade6");
        // The field check's scores and threshold carry their marks too.
        const checks = Locator.all(timeline, Locator.className("check")).map((node) => Locator.textOf(node));
        expect(checks.filter((text) => text.startsWith("Amount matches the image: 0,40"))).toEqual([
          "Amount matches the image: 0,40 from the scoring modelpasses at 0,90",
          "Amount matches the image: 0,40 from the scoring modelpasses at 0,90",
        ]);
      }),
    ),
  );

  it.effect("a decided job: the exit card in the accept tone with the outcome and the reason as sent", () =>
    run(ok(), `/console/trace/${DECIDED}`, (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role("heading", { name: /^Job / })).toExist();
        const exit = play.root.get(
          Locator.and(Locator.attr("data-card", "exit"), Locator.attr("data-tone", "accept")),
        ) as TestHost.TestElement;
        expect(Locator.textOf(exit)).toContain("Exit: accepted");
        expect(Locator.textOf(exit)).toContain(
          "Clause 4.2 (Business meals) covers this receipt; 359.02 TRY is reimbursable.",
        );
        expect(Locator.textOf(exit)).toContain("provisional until the payment run");
        expect(textsOf(play, "timeline", "event")).toEqual(decidedTraceJson.entries.map((entry) => entry.event));
        yield* play.expect(Locator.text("Fixed trigger: unseen merchant")).toExist();
        yield* play.expect(Locator.text("Energy of this job")).toExist();
      }),
    ),
  );
});

describe("the image (REQ-346, INV-25)", () => {
  it.effect(
    "one request to the image endpoint by the job's image id; a refetch of the exports does not repeat it",
    () =>
      run(ok(), `/console/trace/${PASS_UP}`, (play, _router, seen) =>
        Effect.gen(function* () {
          yield* play.expect(HtmlLocator.role("img", { name: /receipt image/ })).toExist();
          const img = play.root.get(HtmlLocator.role("img", { name: /receipt image/ })) as TestHost.TestElement;
          expect(String(img.attrs.src ?? img.props.src)).toMatch(/^data:image\/png;base64,/);
          expect(paths(seen, "/api/exports/images/").map((s) => s.path)).toEqual([
            `/api/exports/images/${PASS_UP_IMAGE}`,
          ]);
          expect(paths(seen, "/api/exports/trace/")).toHaveLength(1);
          // Every notice refetches the jobs export; the trace is not tagged (story 107).
          yield* play.click("Refetch the exports");
          expect(paths(seen, "/api/exports/trace/")).toHaveLength(1);
          expect(paths(seen, "/api/exports/jobs")).toHaveLength(2);
          // A notice naming the job: its trace, a second later (coalesced).
          yield* play.click("Refetch the trace");
          yield* TestClock.adjust("1 second");
          yield* TestHost.settle;
          expect(paths(seen, "/api/exports/trace/")).toHaveLength(2);
          expect(paths(seen, "/api/exports/images/")).toHaveLength(1);
        }),
      ),
  );

  it.effect("an image that fails to load says so in its card; the trace still shows", () =>
    run({ ...ok(), imageFails: true }, `/console/trace/${PASS_UP}`, (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text("The image could not be loaded.")).toExist();
        yield* play.expect(Locator.attr("data-card", "pass-up")).toExist();
      }),
    ),
  );
});

describe("the states (REQ-243)", () => {
  it.effect("no job chosen: Choose a job, and no trace is asked for", () =>
    run(ok(), "/console/trace", (play, _router, seen) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role("heading", { name: "Choose a job" })).toExist();
        expect(paths(seen, "/api/exports/trace/")).toEqual([]);
        // The rail lists the jobs, newest first, each a link to its trace.
        const links = Locator.all(play.root.get(Locator.className("rail")), Locator.className("rail-item"));
        expect(links.map((node) => (node as TestHost.TestElement).attrs.href)).toEqual([
          `/console/trace/${DECIDED}`,
          `/console/trace/${PASS_UP}`,
        ]);
      }),
    ),
  );

  it.effect("an unknown id: No job has this id, with the id", () =>
    run(ok(), `/console/trace/${UNKNOWN}`, (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role("heading", { name: "No job has this id" })).toExist();
        yield* play.expect(Locator.text(UNKNOWN)).toExist();
      }),
    ),
  );

  it.effect("a malformed id: No job has this id, without a request", () =>
    run(ok(), "/console/trace/not-a-job", (play, _router, seen) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role("heading", { name: "No job has this id" })).toExist();
        yield* play.expect(Locator.text("not-a-job")).toExist();
        expect(paths(seen, "/api/exports/trace/")).toEqual([]);
      }),
    ),
  );

  it.effect("a server failure: the reject banner stays until a fetch succeeds; Try again asks again", () => {
    const world = { ...ok(), traceFails: true };
    return run(world, `/console/trace/${PASS_UP}`, (play, _router, seen) =>
      Effect.gen(function* () {
        const alert = HtmlLocator.role("alert");
        yield* play.expect(alert).toHaveText(/The trace could not be loaded\./);
        yield* play.click(HtmlLocator.role("button", { name: "Try again" }));
        yield* TestClock.adjust("1 second");
        yield* TestHost.settle;
        expect(paths(seen, "/api/exports/trace/")).toHaveLength(2);
        yield* play.expect(alert).toHaveText(/The trace could not be loaded\./);
        world.traceFails = false;
        yield* play.click(HtmlLocator.role("button", { name: "Try again" }));
        yield* TestClock.adjust("1 second");
        yield* TestHost.settle;
        yield* play.expect(HtmlLocator.role("heading", { name: /^Job / })).toExist();
        yield* play.expect(alert).toBeAbsent();
      }),
    );
  });
});

describe("the rail and the find field", () => {
  it.effect("a jobs export that fails: the rail says so; the trace still shows, without an image", () =>
    run({ ...ok(), jobsFail: true }, `/console/trace/${PASS_UP}`, (play, _router, seen) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text("The list of jobs could not be loaded.")).toExist();
        yield* play.expect(Locator.attr("data-card", "pass-up")).toExist();
        expect(paths(seen, "/api/exports/images/")).toEqual([]);
      }),
    ),
  );

  it.effect("a found id opens its trace; the page and its field stay across the switch between routes", () =>
    run(ok(), "/console/trace", (play, router) =>
      Effect.gen(function* () {
        const field = HtmlLocator.label("Find a job by its id");
        yield* play.type(field, ` ${DECIDED} `);
        yield* play.submit(field);
        expect(router.location().url).toBe(`/console/trace/${DECIDED}`);
        yield* play.expect(Locator.attr("data-card", "exit")).toExist();
        yield* play.expect(field).toHaveValue(` ${DECIDED} `);
        // The chosen job is the current item of the rail.
        const current = play.root.get(Locator.attr("aria-current", "true")) as TestHost.TestElement;
        expect(current.attrs.href).toBe(`/console/trace/${DECIDED}`);
        // Another job: its trace, never the previous one's.
        yield* router.push(AppRoute.ConsoleTraceJob({ params: { jobId: PASS_UP } }));
        yield* play.expect(Locator.attr("data-card", "pass-up")).toExist();
        yield* play.expect(field).toHaveValue(` ${DECIDED} `);
      }),
    ),
  );
});
