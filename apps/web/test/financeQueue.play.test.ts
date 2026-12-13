/**
 * Finance's queue on `TestHost` (story 43, REQ-241, REQ-243, REQ-247, REQ-328, REQ-346, REQ-552, REQ-553, INV-16,
 * INV-20, INV-25): the real `FinanceQueuePage` with its real queries and Commands over `ApiClient`, against a fake
 * server that answers with encoded exports. A small host stands in for the root: it draws the page and has a button
 * that runs `RefetchExports`, as a notice of the update stream does. The whole app, signed in as finance, is checked
 * for a question form.
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { Router, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator, TestHost, type TestHost as TestHostNs } from "effect/ui/testing";
import { FinanceQueuePage } from "../src/page/financeQueue.js";
import { RefetchExports } from "../src/refresh.js";
import { AppRoute } from "../src/routes.js";
import {
  ANCHOR,
  choicesTwo,
  IMAGE_A,
  IMAGE_B,
  JOB_A,
  JOB_B,
  KEY_ONE,
  KEY_TWO,
  notDrawnJson,
  queueJson,
  rowA,
  rowB,
} from "./financeQueueFixtures.js";
import { accounts, makeServer, runApp } from "./support/appWorld.js";
import { fakeServer, json, type Seen } from "./support/fakeServer.js";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);

/** What the fake server knows; tests flip the fields between steps. */
type World = {
  queue: unknown;
  imageFails: boolean;
  /** Image requests answered only once the test resolves this. */
  held?: { readonly imageId: string; readonly gate: Promise<void> };
  /** How the server answers a verdict: recorded (and the queue becomes `afterVerdict`), refused, or failed. */
  verdict: "recorded" | "refused" | "failed";
  afterVerdict?: unknown;
};

/** The bytes of each image differ, so a `src` tells which one is shown. */
const pngOf = (imageId: string) => new Uint8Array([...PNG, imageId === IMAGE_A ? 0xa1 : 0xb2]);

const answer =
  (world: World) =>
  async (seen: Seen): Promise<Response> => {
    if (seen.method === "GET" && seen.path === "/api/exports/finance-queue") return json(200, world.queue);
    if (seen.method === "GET" && seen.path.startsWith("/api/exports/images/")) {
      const imageId = seen.path.slice("/api/exports/images/".length);
      if (world.held?.imageId === imageId) await world.held.gate;
      return world.imageFails
        ? new Response("boom", { status: 500 })
        : new Response(pngOf(imageId), { status: 200, headers: { "content-type": "image/png" } });
    }
    if (seen.method === "POST" && seen.path === "/api/inbox/human-verdict") {
      if (world.verdict === "refused") return json(409, { _tag: "VerdictRefused" });
      if (world.verdict === "failed") return new Response("boom", { status: 500 });
      if (world.afterVerdict !== undefined) world.queue = world.afterVerdict;
      return new Response(null, { status: 202 });
    }
    return json(404, {});
  };

const HostMessage = UiSchema.TaggedEnum({ ClickedRefetch: {} });

const Host = Html.component({
  name: "FinanceQueueHost",
  model: Schema.Struct({}),
  message: HostMessage,
}).make({
  init: () => ({}),
  update: { ClickedRefetch: ($) => $.run(RefetchExports.make()) },
  view: (h) =>
    h.div.children(
      h.button.attr("type", "button").on("click", HostMessage.ClickedRefetch()).children("Refetch the exports"),
      h.div.class("view").children(FinanceQueuePage(h, { key: "finance-queue", props: { anchorDate: ANCHOR } })),
    ),
});

type Play = HtmlPlay.HtmlPlay<unknown, unknown, never, unknown>;

const run = <A, E>(
  world: World,
  body: (play: Play, seen: ReadonlyArray<Seen>) => Effect.Effect<A, E, TestHost.TestHost>,
) => {
  const server = fakeServer(answer(world));
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Host, {});
    return yield* body(play as never, server.seen);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        server.layer,
        RefetchExports.layer,
        Router.memory({ routes: AppRoute, url: "/finance/queue" }),
      ).pipe(Layer.provideMerge(TestHost.layer())),
    ),
  );
};

const requests = (seen: ReadonlyArray<Seen>) => seen.map((s) => `${s.method} ${s.path}`);

const bodyOf = (seen: Seen): unknown =>
  seen.body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(seen.body.body)) : undefined;

/** Every attribute value and text of the tree, as one string: what the screen shows or carries. */
const everythingShown = (node: TestHostNs.TestNode): string => {
  if (node._tag !== "Element") return Locator.textOf(node);
  const attrs = Object.values(node.attrs).map(String).join(" ");
  return `${attrs} ${node.children.map(everythingShown).join(" ")}`;
};

const shown = (play: Play) => everythingShown(play.root.get(Locator.className("view")) as TestHostNs.TestNode);

const ok = (queue: unknown = queueJson([rowA])): World => ({ queue, imageFails: false, verdict: "recorded" });

const accept = HtmlLocator.role("radio", { name: "Accept" });
const band = HtmlLocator.label("Amount band");
const clause = HtmlLocator.label("Policy clause");
const category = HtmlLocator.label("Category");
const reason = HtmlLocator.label("Reason");
const record = HtmlLocator.role("button", { name: "Record verdict" });
const image = HtmlLocator.role("img", { name: "The receipt image, as stored" });

/** Fills the form completely, as a person would. */
const fill = (play: Play) =>
  Effect.gen(function* () {
    yield* play.click(accept);
    yield* play.change(band, "500-to-5000");
    yield* play.change(clause, "4.2");
    yield* play.change(category, "meal");
    yield* play.type(reason, "A business meal with a client, itemised.");
  });

const optionTexts = (play: Play, locator: Locator.Locator) =>
  Locator.all(play.root.get(locator), Locator.tag("option")).map((node) => Locator.textOf(node));

describe("the queue (REQ-247, REQ-552, REQ-553)", () => {
  it.effect("the first open row's image beside an empty form whose choices are its choice set's", () =>
    run(ok(queueJson([rowA, rowB])), (play, seen) =>
      Effect.gen(function* () {
        yield* play.expect(image).toExist();
        yield* play.expect(HtmlLocator.role("heading", { name: "Today's queue" })).toExist();
        // The two counts as sent, each with its mark; the day with its date.
        const counts = Locator.all(play.root.get(Locator.className("view-head")), Locator.className("num"));
        expect(counts.map((node) => Locator.textOf(node))).toEqual(["5counted", "12counted"]);
        yield* play.expect(Locator.text("working day 6, Thu 3 Dec 2026")).toExist();
        yield* play.expect(HtmlLocator.role("progressbar")).toHaveAttribute("aria-valuenow", "5");
        yield* play.expect(HtmlLocator.role("progressbar")).toHaveAttribute("aria-valuemax", "12");
        // Regions in the mockup's order: the view head, then the queue item with the image left and the form right.
        const judge = play.root.get(Locator.className("judge")) as TestHostNs.TestElement;
        const sides = judge.children.flatMap((child) => (child._tag === "Element" ? [child.tag] : []));
        expect(sides).toEqual(["div", "form"]);

        // Row A names choice set two: its bands, clauses and categories, as sent.
        expect(optionTexts(play, band)).toEqual(["Choose a band", ...choicesTwo.policy.bands.map((b) => b.label)]);
        expect(optionTexts(play, clause)).toEqual(["Choose a clause", "4.1 Local transport", "4.2 Meals with guests"]);
        expect(optionTexts(play, category)).toEqual(["Choose a category", ...choicesTwo.categories]);
        // Empty: nothing chosen, nothing typed.
        yield* play.expect(accept).toHaveAttribute("aria-checked", "false");
        yield* play.expect(HtmlLocator.role("radio", { name: "Reject" })).toHaveAttribute("aria-checked", "false");
        yield* play.expect(band).toHaveValue("");
        yield* play.expect(reason).toHaveValue("");
        yield* play.expect(record).toBeDisabled(false);

        // One image request, by the first row's first image id; nothing of the second row.
        expect(requests(seen)).toEqual(["GET /api/exports/finance-queue", `GET /api/exports/images/${IMAGE_A}`]);
        // Nothing that names the job, its image, its choice set or a version is on the screen.
        const all = shown(play);
        for (const hidden of [JOB_A, JOB_B, IMAGE_A, IMAGE_B, KEY_ONE, KEY_TWO, "policyVersion", "version"]) {
          expect(all, hidden).not.toContain(hidden);
        }
        // Not even a run of a job id's hex digits, in any text or attribute (element ids included).
        for (const run of [JOB_A, JOB_B].flatMap((id) => id.split("-")).filter((part) => part.length >= 4)) {
          expect(all, run).not.toContain(run);
        }
      }),
    ),
  );

  it.effect("judging one: exactly one human-verdict request with the blind form; the toast; the refetch", () => {
    const world: World = { ...ok(), afterVerdict: queueJson([], { judged: 6 }) };
    return run(world, (play, seen) =>
      Effect.gen(function* () {
        yield* play.expect(image).toExist();
        yield* fill(play);
        yield* play.click(record);
        yield* play.expect(Locator.text("Verdict recorded")).toExist();
        // The export dropped the row: the queue is judged, with the counts as the export now sends them.
        yield* play.expect(HtmlLocator.role("heading", { name: "Today's queue is judged" })).toExist();
        expect(requests(seen)).toEqual([
          "GET /api/exports/finance-queue",
          `GET /api/exports/images/${IMAGE_A}`,
          "POST /api/inbox/human-verdict",
          "GET /api/exports/finance-queue",
        ]);
        const [sent] = seen.filter((s) => s.method === "POST");
        expect(sent === undefined ? undefined : bodyOf(sent)).toEqual({
          _tag: "FinanceVerdict",
          jobId: JOB_A,
          verdict: "accept",
          form: {
            band: "500-to-5000",
            clause: "4.2",
            category: "meal",
            reason: "A business meal with a client, itemised.",
          },
        });
        const counts = Locator.all(play.root.get(Locator.className("view-head")), Locator.className("num"));
        expect(counts.map((node) => Locator.textOf(node))).toEqual(["6counted", "12counted"]);
      }),
    );
  });

  it.effect("no optimistic removal: while the export still holds the row, its form stays closed and says why", () =>
    run(ok(), (play, seen) =>
      Effect.gen(function* () {
        yield* play.expect(image).toExist();
        yield* fill(play);
        yield* play.click(record);
        yield* play.expect(Locator.text("Verdict recorded")).toExist();
        yield* play.expect(image).toExist();
        yield* play.expect(record).toBeDisabled();
        yield* play
          .expect(Locator.text("Your verdict is recorded. The next receipt opens when the queue is read again."))
          .toExist();
        // A second submit sends nothing.
        yield* play.submit(reason);
        expect(seen.filter((s) => s.method === "POST")).toHaveLength(1);
      }),
    ),
  );

  it.effect("a day over the queue capacity says by how much, as sent, with its trust mark", () =>
    run(ok(queueJson([rowA], { excess: 35 })), (play) =>
      Effect.gen(function* () {
        yield* play.expect(image).toExist();
        const line = play.root.get(Locator.text(" over the queue capacity"));
        expect(Locator.textOf(line)).toBe("35counted over the queue capacity");
        const mark = Locator.all(line, Locator.className("trust")) as ReadonlyArray<TestHostNs.TestElement>;
        expect(mark.map((node) => node.attrs["data-trust"])).toEqual(["counted"]);
      }),
    ),
  );

  it.effect("a day within the capacity says nothing about it", () =>
    run(ok(), (play) =>
      Effect.gen(function* () {
        yield* play.expect(image).toExist();
        yield* play.expect(Locator.text("over the queue capacity")).toBeAbsent();
      }),
    ),
  );

  it.effect("the image is asked for once per id: a refetch of the exports does not repeat it", () =>
    run(ok(), (play, seen) =>
      Effect.gen(function* () {
        yield* play.expect(image).toExist();
        yield* play.click("Refetch the exports");
        yield* play.click("Refetch the exports");
        expect(requests(seen)).toEqual([
          "GET /api/exports/finance-queue",
          `GET /api/exports/images/${IMAGE_A}`,
          "GET /api/exports/finance-queue",
          "GET /api/exports/finance-queue",
        ]);
      }),
    ),
  );

  it.effect("a refetch that brings another first row gives an empty form bound to it", () => {
    const world = ok(queueJson([rowA, rowB]));
    return run(world, (play) =>
      Effect.gen(function* () {
        yield* play.expect(image).toExist();
        yield* play.type(reason, "Half typed");
        // Row A left because it was judged: its day's judged count rose.
        world.queue = queueJson([rowB], { judged: 6 });
        yield* play.click("Refetch the exports");
        yield* play.expect(reason).toHaveValue("");
        // Row B names choice set one.
        expect(optionTexts(play, band)).toEqual(["Choose a band", "Under ₺1.000", "Over ₺1.000"]);
      }),
    );
  });
});

describe("the form's states (REQ-247)", () => {
  it.effect("incomplete: a line under each missing answer, the focus on the first, and no request", () =>
    run(ok(), (play, seen) =>
      Effect.gen(function* () {
        yield* play.expect(image).toExist();
        yield* play.change(band, "over-5000");
        yield* play.click(record);
        yield* play.expect(Locator.text("Choose accept or reject.")).toExist();
        yield* play.expect(Locator.text("Choose the clause you see.")).toExist();
        yield* play.expect(Locator.text("Choose the category you see.")).toExist();
        yield* play.expect(Locator.text("Write your reason.")).toExist();
        yield* play.expect(Locator.text("Choose the amount band you see.")).toBeAbsent();
        yield* play.expect(clause).toHaveAttribute("aria-invalid", "true");
        yield* play.expect(band).toBeFocused(false);
        yield* play.expect(accept).toBeFocused();
        expect(seen.filter((s) => s.method === "POST")).toEqual([]);
      }),
    ),
  );

  it.effect("the verdict is a radio group: the arrow keys move the choice and the focus", () =>
    run(ok(), (play) =>
      Effect.gen(function* () {
        yield* play.expect(image).toExist();
        const reject = HtmlLocator.role("radio", { name: "Reject" });
        yield* play.expect(accept).toHaveAttribute("tabindex", "0");
        yield* play.expect(reject).toHaveAttribute("tabindex", "-1");
        yield* play.focus(accept);
        yield* play.keydown(accept, "ArrowRight");
        yield* play.expect(reject).toHaveAttribute("aria-checked", "true");
        yield* play.expect(reject).toBeFocused();
        yield* play.expect(reject).toHaveAttribute("tabindex", "0");
        yield* play.keydown(reject, "ArrowLeft");
        yield* play.expect(accept).toHaveAttribute("aria-checked", "true");
        yield* play.expect(accept).toBeFocused();
      }),
    ),
  );

  it.effect("a reason of spaces only is missing", () =>
    run(ok(), (play, seen) =>
      Effect.gen(function* () {
        yield* play.expect(image).toExist();
        yield* fill(play);
        yield* play.type(reason, "   ");
        yield* play.click(record);
        yield* play.expect(Locator.text("Write your reason.")).toExist();
        yield* play.expect(reason).toBeFocused();
        expect(seen.filter((s) => s.method === "POST")).toEqual([]);
      }),
    ),
  );

  it.effect("judged by a colleague (409): the banner, a refetch, and the form stays closed", () =>
    run({ ...ok(), verdict: "refused" }, (play, seen) =>
      Effect.gen(function* () {
        yield* play.expect(image).toExist();
        yield* fill(play);
        yield* play.click(record);
        yield* play
          .expect(HtmlLocator.role("alert"))
          .toHaveText(
            /A colleague recorded a verdict on that receipt while you were looking\. Yours was not recorded\./,
          );
        yield* play.expect(Locator.text("Verdict recorded")).toBeAbsent();
        yield* play.expect(record).toBeDisabled();
        expect(requests(seen).filter((r) => r === "GET /api/exports/finance-queue")).toHaveLength(2);
        expect(seen.filter((s) => s.method === "POST")).toHaveLength(1);
      }),
    ),
  );

  it.effect("the send fails: the form reopens with what was typed and says why on its first line", () =>
    run({ ...ok(), verdict: "failed" }, (play, seen) =>
      Effect.gen(function* () {
        yield* play.expect(image).toExist();
        yield* fill(play);
        yield* play.click(record);
        yield* play.expect(Locator.text("Not recorded. ")).toExist();
        yield* play.expect(record).toBeDisabled(false);
        yield* play.expect(reason).toHaveValue("A business meal with a client, itemised.");
        yield* play.expect(accept).toHaveAttribute("aria-checked", "true");
        yield* play.expect(band).toHaveValue("500-to-5000");
        yield* play.expect(Locator.text("Verdict recorded")).toBeAbsent();
        expect(requests(seen).filter((r) => r === "GET /api/exports/finance-queue")).toHaveLength(1);
      }),
    ),
  );
});

describe("the image (REQ-346)", () => {
  it.effect("the next row's form stays closed until its own image has loaded: never beside the previous image", () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const world: World = { ...ok(queueJson([rowA, rowB])), held: { imageId: IMAGE_B, gate } };
    return run(world, (play) =>
      Effect.gen(function* () {
        yield* play.expect(image).toExist();
        const srcOf = () => (play.root.get(image) as TestHostNs.TestElement).attrs.src;
        const srcA = srcOf();
        world.queue = queueJson([rowB]);
        yield* play.click("Refetch the exports");
        yield* play.expect(record).toBeDisabled();
        yield* play
          .expect(Locator.text("You judge from the image. The form opens when the image has loaded."))
          .toExist();
        yield* play.expect(image).toBeAbsent();
        release();
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 0)));
        yield* play.expect(image).toExist();
        expect(srcOf()).not.toBe(srcA);
        yield* play.expect(record).toBeDisabled(false);
      }),
    );
  });

  it.effect("an image that fails: the banner with Try again; the form stays closed until the image loads", () => {
    const world = { ...ok(), imageFails: true };
    return run(world, (play, seen) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text("The image could not be loaded.")).toExist();
        yield* play.expect(record).toBeDisabled();
        yield* play.expect(reason).toBeDisabled();
        yield* play
          .expect(Locator.text("You judge from the image. The form opens when the image has loaded."))
          .toExist();
        world.imageFails = false;
        yield* play.click(HtmlLocator.role("button", { name: "Try again" }));
        yield* play.expect(image).toExist();
        yield* play.expect(record).toBeDisabled(false);
        expect(requests(seen).filter((r) => r.startsWith("GET /api/exports/images/"))).toEqual([
          `GET /api/exports/images/${IMAGE_A}`,
          `GET /api/exports/images/${IMAGE_A}`,
        ]);
      }),
    );
  });
});

describe("the empty states (REQ-243)", () => {
  it.effect("no queue drawn yet: No queue yet, and how one appears", () =>
    run(ok(notDrawnJson), (play, seen) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role("heading", { name: "No queue yet" })).toExist();
        yield* play.expect(Locator.text("The queue for a working day is drawn at its day close.")).toExist();
        yield* play.expect(Locator.tag("form")).toBeAbsent();
        expect(requests(seen)).toEqual(["GET /api/exports/finance-queue"]);
      }),
    ),
  );

  it.effect("every receipt judged: the judged state with the last day's counts as sent", () =>
    run(ok(queueJson([], { judged: 12 })), (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role("heading", { name: "Today's queue is judged" })).toExist();
        const counts = Locator.all(play.root.get(Locator.className("view-head")), Locator.className("num"));
        expect(counts.map((node) => Locator.textOf(node))).toEqual(["12counted", "12counted"]);
      }),
    ),
  );

  it.effect("the export fails: the could-not-load banner; Try again asks again", () => {
    const world = ok({ _tag: "nonsense" });
    return run(world, (play, seen) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role("alert")).toHaveText(/The queue could not be loaded\./);
        world.queue = queueJson([rowA]);
        yield* play.click(HtmlLocator.role("button", { name: "Try again" }));
        yield* play.expect(image).toExist();
        expect(requests(seen).filter((r) => r === "GET /api/exports/finance-queue")).toHaveLength(2);
      }),
    );
  });
});

describe("blindness (INV-16, REQ-328)", () => {
  const planted = {
    decision: "planted-decision-accept",
    level: "planted-level-student",
    reason: "planted-reason-within-the-limit",
    confidence: 0.4242,
    stratum: "planted-stratum-solo",
    golden: "planted-golden-yes",
  };

  it.effect("a row with planted keys is refused by the closed Schema: no planted value reaches the screen", () =>
    run(ok(queueJson([{ ...rowA, ...planted } as never])), (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role("alert")).toHaveText(/The queue could not be loaded\./);
        const all = shown(play);
        for (const value of Object.values(planted)) expect(all).not.toContain(String(value));
        yield* play.expect(Locator.tag("form")).toBeAbsent();
      }),
    ),
  );

  it.effect("the control: the same row without the planted keys is shown", () =>
    run(ok(queueJson([rowA])), (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.tag("form")).toExist();
        yield* play.expect(HtmlLocator.role("alert")).toBeAbsent();
      }),
    ),
  );

  it.effect("the whole app as finance: the queue has no question field and no Ask", () => {
    const server = makeServer({ signedIn: accounts.finance });
    return runApp(server, "/finance/queue", (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role("heading", { name: "No queue yet" })).toExist();
        yield* play.expect(HtmlLocator.role("button", { name: /Ask/ })).toBeAbsent();
        yield* play.expect(HtmlLocator.role("textbox")).toBeAbsent();
        yield* play.expect(Locator.text("question")).toBeAbsent();
        yield* play.expect(Locator.text("Question")).toBeAbsent();
        expect(server.state.requests.filter((request) => request.startsWith("POST "))).toEqual([]);
        expect(server.state.requests).toContain("GET /api/exports/finance-queue");
      }),
    );
  });
});
