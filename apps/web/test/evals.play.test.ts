/**
 * Evals on `TestHost` (story 55, REQ-241, REQ-243, REQ-251, REQ-403, REQ-521, INV-11, INV-20): the real `EvalsPage`
 * with its real queries and Commands over `ApiClient`, against a fake server that answers with encoded exports and
 * records every request. A small host stands in for the root: it draws the page with the session's anchor date.
 */
import { describe, expect, it } from "@effect/vitest";
import { dateOfWorkingDay } from "@kernel/domain/workingDay";
import { type Duration, Effect, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator, TestHost, type TestHost as TestHostNs } from "effect/ui/testing";
import { EvalsPage } from "../src/page/evals.js";
import { RefetchExports } from "../src/refresh.js";
import { formatCalendarDate, workingDayText } from "../src/ui/workingDay.js";
import {
  ANCHOR,
  awaitingJson,
  ELIF,
  emptyJson,
  evalsLogJson,
  MERT,
  P13,
  refusedJson,
  signedJson,
  V12,
  V13,
} from "./evalsFixtures.js";
import { fakeServer, json, type Seen } from "./support/fakeServer.js";

/** What the fake server knows; tests flip the fields between steps. */
type World = {
  evals: unknown;
  loadFails?: boolean;
  logFails?: boolean;
  /** How the server answers a signature, and the export it holds after a 202. */
  sign: () => Response;
  request: () => Response;
  afterPost?: unknown;
};

const answer =
  (world: World) =>
  (seen: Seen): Response => {
    if (seen.method === "GET" && seen.path === "/api/exports/evals") {
      return world.loadFails === true ? new Response("boom", { status: 500 }) : json(200, world.evals);
    }
    if (seen.method === "GET" && seen.path === "/api/exports/settings-log") {
      return world.logFails === true ? new Response("boom", { status: 500 }) : json(200, evalsLogJson());
    }
    const post =
      seen.method === "POST" && seen.path === "/api/inbox/human-verdict"
        ? world.sign
        : seen.method === "POST" && seen.path === "/api/inbox/operator-change"
          ? world.request
          : undefined;
    if (post === undefined) return json(404, {});
    const response = post();
    if (response.status === 202 && world.afterPost !== undefined) world.evals = world.afterPost;
    return response;
  };

const accepted = () => new Response(null, { status: 202 });
const refused =
  (tag: string, status = 409) =>
  () =>
    json(status, { _tag: tag });

const HostMessage = UiSchema.TaggedEnum({ Never: {} });

/** The root's stand-in: the page with the session's anchor date and user (Mert unless a test says otherwise). */
const hostOf = (userId: string) =>
  Html.component({ name: "EvalsHost", model: Schema.Struct({}), message: HostMessage }).make({
    init: () => ({}),
    update: { Never: ($) => $.model },
    view: (h) => h.main.class("view").children(EvalsPage(h, { key: "evals", props: { anchorDate: ANCHOR, userId } })),
  });

type Play = HtmlPlay.HtmlPlay<unknown, unknown, never, unknown>;

const run = <A, E>(
  world: World,
  body: (play: Play, seen: ReadonlyArray<Seen>) => Effect.Effect<A, E, TestHost.TestHost>,
  options?: { readonly delay?: Duration.Input; readonly userId?: string },
) => {
  const server = fakeServer(answer(world), options?.delay === undefined ? undefined : { delay: options.delay });
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(hostOf(options?.userId ?? MERT), {});
    return yield* body(play as never, server.seen);
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(server.layer, RefetchExports.layer).pipe(Layer.provideMerge(TestHost.layer()))),
  );
};

const ok = (evals: unknown = awaitingJson()): World => ({ evals, sign: accepted, request: accepted });

const requests = (seen: ReadonlyArray<Seen>) => seen.map((s) => `${s.method} ${s.path}`);
const posts = (seen: ReadonlyArray<Seen>) => seen.filter((s) => s.method !== "GET");

const bodyOf = (seen: Seen): unknown =>
  seen.body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(seen.body.body)) : undefined;

const elementsOf = (node: TestHostNs.TestNode) => Locator.elements(node) as ReadonlyArray<TestHostNs.TestElement>;
const textOf = (play: Play, locator: Locator.Locator) => Locator.textOf(play.root.get(locator));

const card = (name: string) => Locator.attr("data-card", name);
const version = (id: string) => Locator.attr("data-version", id);
const signButton = HtmlLocator.role("button", { name: "Sign promotion" });
const signWhy = HtmlLocator.label("Why you sign");
const requestButton = HtmlLocator.role("button", { name: "Request promotion" });
const versionSelect = HtmlLocator.label("Request a promotion");
const requestWhy = HtmlLocator.label("Why you request it");

/** Settles the Commands and the fake server's answers. */
const settle = Effect.gen(function* () {
  yield* TestHost.settle;
  yield* TestClock.adjust("10 millis");
  yield* TestHost.settle;
});

/** The endpoints the screen may call (REQ-241): two in-message endpoints and the export reads. */
const allowed = new Set([
  "GET /api/exports/evals",
  "GET /api/exports/settings-log",
  "POST /api/inbox/human-verdict",
  "POST /api/inbox/operator-change",
]);

describe("Evals: render (REQ-251, REQ-403, REQ-521, REQ-243)", () => {
  it.effect("the ladder, the golden receipts, the versions with one sign form, reads only", () =>
    run(ok(), (play, seen) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role("heading", { name: "Evals" })).toExist();
        const ladder = textOf(play, card("ladder"));
        expect(ladder).toContain("Demoted");
        expect(ladder).toContain("Not earned");
        expect(ladder).toContain("Fired");
        expect(ladder).toContain(workingDayText(ANCHOR, 11));

        const golden = textOf(play, card("golden"));
        expect(golden).toContain("working day 10");
        expect(golden).toContain(formatCalendarDate(dateOfWorkingDay(ANCHOR, 10)));
        expect(golden).toContain("golden: 5 of 6 agree");

        // REQ-403: the bound as sent, with the estimated mark.
        yield* play.expect(Locator.text("0,00684")).toExist();

        // The history: signed and demoted.
        expect(textOf(play, card("history"))).toContain("demoted");

        // One form, on the promotion awaiting a signature, in version 13's card.
        yield* play.expect(signButton).toHaveCount(1);
        yield* play.expect(Locator.attr("data-sign", P13)).toExist();
        expect(textOf(play, version(V13))).toContain("Awaiting a signature");
        expect(textOf(play, version(V12))).toContain("deepseek-v4.1-flash on opencode-go");
        yield* play.expect(requestButton).toExist();

        expect(posts(seen)).toEqual([]);
        expect(new Set(requests(seen))).toEqual(new Set(["GET /api/exports/evals", "GET /api/exports/settings-log"]));
      }),
    ),
  );

  it.effect("REQ-243: mockup 06's regions in order, the composer at the foot", () =>
    run(ok(), (play) =>
      Effect.gen(function* () {
        yield* play.expect(signButton).toExist();
        const all = elementsOf(play.root.get(Locator.className("view")) as TestHostNs.TestNode);
        const at = (match: (el: TestHostNs.TestElement) => boolean) => all.findIndex(match);
        const order = [
          at((el) => (el.attrs.class ?? "").split(" ").includes("view-head")),
          at((el) => el.attrs["data-card"] === "ladder"),
          at((el) => el.attrs["data-card"] === "golden"),
          at((el) => el.tag === "h2" && Locator.textOf(el) === "Student versions, newest last"),
          at((el) => el.attrs["data-version"] === V12),
          at((el) => el.attrs["data-version"] === V13),
          at((el) => (el.attrs.class ?? "").split(" ").includes("composer")),
        ];
        expect(order.every((index) => index >= 0)).toBe(true);
        expect([...order].sort((a, b) => a - b)).toEqual(order);
      }),
    ),
  );

  it.effect("loading: skeleton, composer closed; could not load: a banner and Try again", () => {
    const world: World = { ...ok(), loadFails: true };
    return run(
      world,
      (play, seen) =>
        Effect.gen(function* () {
          yield* play.expect(HtmlLocator.role("status", { name: "Loading evals" })).toExist();
          yield* play.expect(requestButton).toBeDisabled();
          yield* TestClock.adjust("1 second");
          yield* TestHost.settle;
          yield* play.expect(Locator.text("Evals could not be loaded.")).toExist();
          yield* play.expect(requestButton).toBeDisabled();
          world.loadFails = false;
          yield* play.click("Try again");
          yield* TestClock.adjust("1 second");
          yield* TestHost.settle;
          yield* play.expect(card("ladder")).toExist();
          yield* play.expect(requestButton).toBeDisabled(false);
          expect(requests(seen).filter((r) => r === "GET /api/exports/evals").length).toBe(2);
        }),
      { delay: "1 second" },
    );
  });

  it.effect("empty: 'No judged receipts yet', no golden card, the composer stays", () =>
    run(ok(emptyJson()), (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role("heading", { name: "No judged receipts yet" })).toExist();
        yield* play.expect(card("golden")).toBeAbsent();
        yield* play.expect(card("ladder")).toBeAbsent();
        yield* play.expect(requestButton).toBeDisabled(false);
      }),
    ),
  );
});

describe("Evals: sending (REQ-243)", () => {
  it.effect("while a sign and a request are in flight: 'Signing' and 'Requesting', the controls disabled", () =>
    run(
      ok(),
      (play, seen) =>
        Effect.gen(function* () {
          yield* TestClock.adjust("1 second");
          yield* TestHost.settle;
          yield* play.type(signWhy, "Fuel passed.");
          yield* play.click(signButton);
          yield* play.change(versionSelect, V13);
          yield* play.type(requestWhy, "Ready.");
          yield* play.click(requestButton);
          yield* TestHost.settle;
          yield* play.expect(HtmlLocator.role("button", { name: "Signing" })).toBeDisabled();
          yield* play.expect(signWhy).toBeDisabled();
          yield* play.expect(HtmlLocator.role("button", { name: "Requesting" })).toBeDisabled();
          yield* play.expect(versionSelect).toBeDisabled();
          yield* play.expect(requestWhy).toBeDisabled();
          yield* TestClock.adjust("1 second");
          yield* TestHost.settle;
          yield* play.expect(Locator.text("Promotion requested")).toExist();
          expect(posts(seen).map((s) => `${s.method} ${s.path}`)).toEqual([
            "POST /api/inbox/human-verdict",
            "POST /api/inbox/operator-change",
          ]);
        }),
      { delay: "1 second" },
    ),
  );
});

describe("Evals: the version choices", () => {
  it.effect("the settings log could not be read: the composer stays closed and a banner says why", () => {
    const world: World = { ...ok(), logFails: true };
    return run(world, (play, seen) =>
      Effect.gen(function* () {
        yield* play.expect(card("ladder")).toExist();
        yield* play
          .expect(Locator.text("The student versions could not be loaded, so a promotion cannot be requested."))
          .toExist();
        yield* play.expect(requestButton).toBeDisabled();
        world.logFails = false;
        yield* play.click("Try again");
        yield* settle;
        yield* play.expect(requestButton).toBeDisabled(false);
        expect(requests(seen).filter((r) => r === "GET /api/exports/settings-log").length).toBe(2);
      }),
    );
  });
});

describe("Evals: sign (REQ-251, INV-11)", () => {
  it.effect(
    "after a 202 the form stays closed until the export drops the promotion: a second press sends nothing",
    () =>
      run(ok(), (play, seen) =>
        Effect.gen(function* () {
          yield* play.type(signWhy, "Fuel passed.");
          yield* play.click(signButton);
          yield* settle;
          yield* play.expect(Locator.text("Promotion signed")).toExist();
          // The export still lists the promotion as awaiting: the form is drawn, closed.
          yield* play.expect(signButton).toBeDisabled();
          yield* play.submit(signWhy);
          yield* settle;
          expect(posts(seen).length).toBe(1);
        }),
      ),
  );

  it.effect("one Review of the student version; toast 'Promotion signed'; the ladder moves only on the refetch", () => {
    const world: World = { ...ok(), afterPost: signedJson() };
    return run(world, (play, seen) =>
      Effect.gen(function* () {
        yield* play.type(signWhy, "Fuel passed at the second look.");
        yield* play.click(signButton);
        yield* settle;
        expect(posts(seen).map((s) => `${s.method} ${s.path}`)).toEqual(["POST /api/inbox/human-verdict"]);
        expect(bodyOf(posts(seen)[0] as Seen)).toEqual({
          _tag: "Review",
          subject: { _tag: "StudentVersion", promotionId: P13 },
          approve: true,
          note: "Fuel passed at the second look.",
        });
        yield* play.expect(Locator.text("Promotion signed")).toExist();
        // The refetched export: fuel earned by version 13, no promotion awaits a signature.
        expect(requests(seen).filter((r) => r === "GET /api/exports/evals").length).toBe(2);
        expect(textOf(play, card("ladder"))).toContain("Earned");
        yield* play.expect(signButton).toBeAbsent();
        expect(requests(seen).every((r) => allowed.has(r))).toBe(true);
        yield* TestClock.adjust("4 seconds");
        yield* TestHost.settle;
        yield* play.expect(Locator.text("Promotion signed")).toBeAbsent();
      }),
    );
  });

  it.effect("seen by its publisher: no sign form, the sentence in its place, 'Any operator other than you'", () =>
    run(
      ok(),
      (play, seen) =>
        Effect.gen(function* () {
          yield* play.expect(card("ladder")).toExist();
          yield* play.expect(signButton).toBeAbsent();
          yield* play.expect(signWhy).toBeAbsent();
          yield* play.expect(Locator.text("You published this version. A different operator must sign it.")).toExist();
          expect(textOf(play, version(V13))).toContain("Any operator other than you");
          expect(textOf(play, version(V13))).toContain("Published byYou");
          expect(posts(seen)).toEqual([]);
        }),
      { userId: ELIF },
    ),
  );

  it.effect("a promotion refused at the cap says why, with a link to Agents' settings; no sign form", () =>
    run(ok(refusedJson("earned-kinds-cap")), (play) =>
      Effect.gen(function* () {
        yield* play.expect(card("ladder")).toExist();
        yield* play.expect(signButton).toBeAbsent();
        expect(textOf(play, version(V13))).toContain(
          "Not signed: more kinds passed than the cap on earned kinds allows.",
        );
        yield* play
          .expect(HtmlLocator.role("link", { name: "Agents' settings" }))
          .toHaveAttribute("href", "/console/settings");
      }),
    ),
  );

  it.effect("409 SignerIsPublisher: the sentence in place of the form, no disabled button", () => {
    const world: World = { ...ok(), sign: refused("SignerIsPublisher") };
    return run(world, (play, seen) =>
      Effect.gen(function* () {
        yield* play.type(signWhy, "Mine.");
        yield* play.click(signButton);
        yield* settle;
        expect(posts(seen).length).toBe(1);
        yield* play.expect(Locator.text("You published this version. A different operator must sign it.")).toExist();
        yield* play.expect(signButton).toBeAbsent();
        yield* play.expect(signWhy).toBeAbsent();
        yield* play.expect(Locator.text("Promotion signed")).toBeAbsent();
      }),
    );
  });

  for (const [tag, status, words] of [
    ["PromotionNotAwaitingSignature", 409, "Not signed. The promotion no longer waits for a signature."],
    ["PromotionNotFound", 404, "Not signed. The kernel has no such promotion."],
  ] as const) {
    it.effect(`${status} ${tag}: an error line, the text kept, the export refetched`, () => {
      const world: World = { ...ok(), sign: refused(tag, status) };
      return run(world, (play, seen) =>
        Effect.gen(function* () {
          yield* play.type(signWhy, "Late.");
          yield* play.click(signButton);
          yield* settle;
          yield* play.expect(Locator.text(words)).toExist();
          yield* play.expect(signWhy).toHaveValue("Late.");
          expect(requests(seen).filter((r) => r === "GET /api/exports/evals").length).toBe(2);
        }),
      );
    });
  }

  it.effect("an empty why sends nothing and says so", () =>
    run(ok(), (play, seen) =>
      Effect.gen(function* () {
        yield* play.click(signButton);
        yield* settle;
        yield* play.expect(Locator.text("Write why. It is recorded as written.")).toExist();
        yield* play.expect(signWhy).toHaveAttribute("aria-invalid", "true");
        expect(posts(seen)).toEqual([]);
      }),
    ),
  );
});

describe("Evals: request (REQ-251, REQ-241)", () => {
  it.effect("one RequestPromotion {bundleVersionId, why}; toast 'Promotion requested'; refetched", () =>
    run(ok(), (play, seen) =>
      Effect.gen(function* () {
        yield* play.expect(requestButton).toBeDisabled(false);
        yield* play.change(versionSelect, V13);
        yield* play.type(requestWhy, "Version 13 is ready.");
        yield* play.click(requestButton);
        yield* settle;
        expect(posts(seen).map((s) => `${s.method} ${s.path}`)).toEqual(["POST /api/inbox/operator-change"]);
        expect(bodyOf(posts(seen)[0] as Seen)).toEqual({
          _tag: "RequestPromotion",
          bundleVersionId: V13,
          why: "Version 13 is ready.",
        });
        yield* play.expect(Locator.text("Promotion requested")).toExist();
        yield* play.expect(requestWhy).toHaveValue("");
        expect(requests(seen).filter((r) => r === "GET /api/exports/evals").length).toBe(2);
        expect(requests(seen).every((r) => allowed.has(r))).toBe(true);
      }),
    ),
  );

  it.effect("a toast that comes and goes keeps the text typed in a sign form", () =>
    run(ok(), (play) =>
      Effect.gen(function* () {
        yield* play.type(signWhy, "Half written");
        yield* play.change(versionSelect, V13);
        yield* play.type(requestWhy, "Ready.");
        yield* play.click(requestButton);
        yield* settle;
        yield* play.expect(Locator.text("Promotion requested")).toExist();
        yield* play.expect(signWhy).toHaveValue("Half written");
        yield* TestClock.adjust("4 seconds");
        yield* TestHost.settle;
        yield* play.expect(Locator.text("Promotion requested")).toBeAbsent();
        yield* play.expect(signWhy).toHaveValue("Half written");
      }),
    ),
  );

  it.effect("422 ValueRefused: 'Not requested: …' on the composer's line, the text kept", () => {
    const world: World = { ...ok(), request: refused("ValueRefused", 422) };
    return run(world, (play, seen) =>
      Effect.gen(function* () {
        yield* play.change(versionSelect, V12);
        yield* play.type(requestWhy, "Again.");
        yield* play.click(requestButton);
        yield* settle;
        expect(posts(seen).length).toBe(1);
        yield* play
          .expect(
            Locator.text("Not requested: the version is unknown, is the live one, or was published by the bootstrap."),
          )
          .toExist();
        yield* play.expect(requestWhy).toHaveValue("Again.");
        yield* play.expect(Locator.text("Promotion requested")).toBeAbsent();
      }),
    );
  });

  it.effect("no version chosen: nothing sent", () =>
    run(ok(), (play, seen) =>
      Effect.gen(function* () {
        yield* play.type(requestWhy, "Something.");
        yield* play.click(requestButton);
        yield* settle;
        yield* play.expect(Locator.text("Choose a version.")).toExist();
        expect(posts(seen)).toEqual([]);
      }),
    ),
  );
});
