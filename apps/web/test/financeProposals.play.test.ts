/**
 * Finance's Proposals on `TestHost` (story 61, REQ-241, REQ-243, REQ-248, REQ-328, AD-11, AD-16, AD-20): the real
 * `FinanceProposalsPage` with its real query and Command over `ApiClient`, against a fake server that answers with
 * encoded exports and the human-verdict endpoint's declared refusals. A small host stands in for the root, with a
 * button that runs `RefetchExports`. The whole app, signed in as finance, is checked for a question form.
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { Router, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator, TestHost, type TestHost as TestHostNs } from "effect/ui/testing";
import { FinanceProposalsPage } from "../src/page/financeProposals.js";
import { RefetchExports } from "../src/refresh.js";
import { AppRoute } from "../src/routes.js";
import {
  emptyMemoryJson,
  KIND_GIFT,
  KIND_MEAL,
  memoryJson,
  PROPOSAL_A,
  PROPOSAL_B,
  proposalA,
  proposalB,
} from "./memoryFixtures.js";
import { accounts, makeServer, runApp } from "./support/appWorld.js";
import { fakeServer, json, type Seen } from "./support/fakeServer.js";

type Verdict = "recorded" | "gone" | "reviewed" | "full" | "bare409" | "failed";

/** What the fake server knows; tests flip the fields between steps. */
type World = {
  memory: unknown;
  verdict: Verdict;
  /** The export after a recorded review, if it changes. */
  afterReview?: unknown;
};

const answer =
  (world: World) =>
  (seen: Seen): Response => {
    if (seen.method === "GET" && seen.path === "/api/exports/memory") return json(200, world.memory);
    if (seen.method === "POST" && seen.path === "/api/inbox/human-verdict") {
      switch (world.verdict) {
        case "gone":
          return json(404, { _tag: "ProposalNotFound" });
        case "reviewed":
          return json(409, { _tag: "ProposalReviewed" });
        case "full":
          return json(409, { _tag: "MemoryAtCapacity" });
        case "bare409":
          return new Response(null, { status: 409 });
        case "failed":
          return new Response("boom", { status: 500 });
        default:
          if (world.afterReview !== undefined) world.memory = world.afterReview;
          return new Response(null, { status: 202 });
      }
    }
    return json(404, {});
  };

const HostMessage = UiSchema.TaggedEnum({ ClickedRefetch: {} });

const Host = Html.component({ name: "ProposalsHost", model: Schema.Struct({}), message: HostMessage }).make({
  init: () => ({}),
  update: { ClickedRefetch: ($) => $.run(RefetchExports.make()) },
  view: (h) =>
    h.div.children(
      h.button.attr("type", "button").on("click", HostMessage.ClickedRefetch()).children("Refetch the exports"),
      h.div.class("view").children(FinanceProposalsPage(h, { key: "finance-proposals" })),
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
        Router.memory({ routes: AppRoute, url: "/finance/proposals" }),
      ).pipe(Layer.provideMerge(TestHost.layer())),
    ),
  );
};

const requests = (seen: ReadonlyArray<Seen>) => seen.map((s) => `${s.method} ${s.path}${s.search}`);

const bodyOf = (seen: Seen): unknown =>
  seen.body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(seen.body.body)) : undefined;

const two = () => memoryJson({ proposals: [proposalA, proposalB] });
const ok = (memory: unknown = two(), verdict: Verdict = "recorded"): World => ({ memory, verdict });

const cards = Locator.attr("data-card", "precedent");
/** The first proposal card, found again at each step. */
const first = Locator.make("the first proposal card", (root) => Locator.all(root, cards).slice(0, 1));
const approve = HtmlLocator.role("radio", { name: "Approve" });
const reason = HtmlLocator.label("Reason");
const record = HtmlLocator.role("button", { name: "Record review" });

/** Approves the first card with a reason, as a person would. */
const approveFirst = (play: Play, text = "The ruling asks for proof on the receipt.") =>
  Effect.gen(function* () {
    yield* play.click(Locator.inside(first, approve));
    yield* play.type(Locator.inside(first, reason), text);
    yield* play.click(Locator.inside(first, record));
  });

/** Every element id of the view, and every attribute that refers to one. */
const idAttributes = (play: Play): ReadonlyArray<string> => {
  const view = play.root.get(Locator.className("view")) as TestHostNs.TestElement;
  const out: Array<string> = [];
  const visit = (node: TestHostNs.TestNode) => {
    if (node._tag !== "Element") return;
    for (const name of ["id", "for", "aria-labelledby", "aria-describedby", "aria-controls"]) {
      const value = node.attrs[name];
      if (value !== undefined) out.push(String(value));
    }
    node.children.forEach(visit);
  };
  visit(view);
  return out;
};

describe("Proposals (REQ-248)", () => {
  it.effect("a card per proposal: its id, clause, kind, the kind's meter as sent, the ruling, a review form", () =>
    run(ok(), (play, seen) =>
      Effect.gen(function* () {
        yield* play.expect(cards).toHaveCount(2);
        yield* play.expect(HtmlLocator.role("heading", { name: "Proposals awaiting review" })).toExist();
        yield* play.expect(Locator.text(proposalA.precedent.ruling)).toExist();
        yield* play.expect(Locator.text(proposalB.precedent.ruling)).toExist();
        yield* play.expect(Locator.text(PROPOSAL_A)).toExist();
        yield* play.expect(Locator.text(KIND_GIFT)).toExist();
        yield* play.expect(Locator.text(KIND_MEAL)).toExist();
        const meters = Locator.all(play.root.get(Locator.className("view")), HtmlLocator.role("meter"));
        expect(meters.map((m) => Locator.textOf(m))).toEqual([
          "The layer of this kind holds3counted of 20counted precedents",
          "The layer of this kind holds20counted of 20counted precedents",
        ]);
        yield* play.expect(record).toHaveCount(2);
        // Finance's read never names a run.
        expect(seen.map((s) => [s.method, s.path, s.search])).toEqual([["GET", "/api/exports/memory", ""]]);
      }),
    ),
  );

  it.effect("approving one: exactly one human-verdict request with the review; the toast; the refetch", () => {
    const world: World = { ...ok(), afterReview: memoryJson({ proposals: [proposalB] }) };
    return run(world, (play, seen) =>
      Effect.gen(function* () {
        yield* play.expect(cards).toHaveCount(2);
        // Typed with spaces around it: the note is sent trimmed.
        yield* approveFirst(play, "  The ruling asks for proof on the receipt.  ");
        yield* play.expect(Locator.text("Review recorded")).toExist();
        yield* play.expect(cards).toHaveCount(1);
        yield* play.expect(Locator.text(proposalA.precedent.ruling)).toBeAbsent();
        expect(requests(seen)).toEqual([
          "GET /api/exports/memory",
          "POST /api/inbox/human-verdict",
          "GET /api/exports/memory",
        ]);
        const [sent] = seen.filter((s) => s.method === "POST");
        expect(sent === undefined ? undefined : bodyOf(sent)).toEqual({
          _tag: "Review",
          subject: { _tag: "Precedent", proposalId: PROPOSAL_A },
          approve: true,
          note: "The ruling asks for proof on the receipt.",
        });
      }),
    );
  });

  it.effect("a draft on one card survives the other card leaving the list", () => {
    const world: World = { ...ok(), afterReview: memoryJson({ proposals: [proposalB] }) };
    const second = Locator.make("the second proposal card", (root) => Locator.all(root, cards).slice(1, 2));
    return run(world, (play) =>
      Effect.gen(function* () {
        yield* play.expect(cards).toHaveCount(2);
        yield* play.click(Locator.inside(second, HtmlLocator.role("radio", { name: "Reject" })));
        yield* play.type(Locator.inside(second, reason), "Half written.");
        yield* play.expect(Locator.inside(second, reason)).toHaveValue("Half written.");
        yield* approveFirst(play);
        yield* play.expect(Locator.text("Review recorded")).toExist();
        yield* play.expect(cards).toHaveCount(1);
        yield* play.expect(Locator.text(proposalB.precedent.ruling)).toExist();
        yield* play.expect(Locator.inside(first, reason)).toHaveValue("Half written.");
        yield* play
          .expect(Locator.inside(first, HtmlLocator.role("radio", { name: "Reject" })))
          .toHaveAttribute("aria-checked", "true");
        // The key is a digest: no element id, nor a reference to one, holds the id or a run of its hex parts.
        const runs = [PROPOSAL_A, PROPOSAL_B].flatMap((id) => [id, ...id.split("-").filter((p) => p.length >= 4)]);
        for (const value of idAttributes(play)) {
          for (const run of runs) expect(value, run).not.toContain(run);
        }
      }),
    );
  });

  it.effect("a refetch that fails keeps the cards and a draft, with the could-not-load banner above them", () => {
    const world = ok();
    return run(world, (play) =>
      Effect.gen(function* () {
        yield* play.expect(cards).toHaveCount(2);
        yield* play.type(Locator.inside(first, reason), "Half written.");
        world.memory = { _tag: "nonsense" };
        yield* play.click(HtmlLocator.role("button", { name: "Refetch the exports" }));
        yield* play.expect(HtmlLocator.role("alert")).toHaveText(/The proposals could not be loaded\./);
        yield* play.expect(cards).toHaveCount(2);
        yield* play.expect(Locator.inside(first, reason)).toHaveValue("Half written.");
      }),
    );
  });

  it.effect("two cards: the second's empty submit and arrow key move the focus inside the second card", () => {
    const second = Locator.make("the second proposal card", (root) => Locator.all(root, cards).slice(1, 2));
    return run(ok(), (play) =>
      Effect.gen(function* () {
        yield* play.expect(cards).toHaveCount(2);
        yield* play.click(Locator.inside(second, record));
        yield* play.expect(Locator.inside(second, Locator.text("Choose approve or reject."))).toExist();
        yield* play.expect(Locator.inside(second, approve)).toBeFocused();
        yield* play.keydown(Locator.inside(second, approve), "ArrowRight");
        const reject = HtmlLocator.role("radio", { name: "Reject" });
        yield* play.expect(Locator.inside(second, reject)).toHaveAttribute("aria-checked", "true");
        yield* play.expect(Locator.inside(second, reject)).toBeFocused();
        yield* play.expect(Locator.inside(first, reject)).toHaveAttribute("aria-checked", "false");
      }),
    );
  });

  it.effect("a reject is sent as approve false", () =>
    run(ok(), (play, seen) =>
      Effect.gen(function* () {
        yield* play.click(Locator.inside(first, HtmlLocator.role("radio", { name: "Reject" })));
        yield* play.type(Locator.inside(first, reason), "Too broad.");
        yield* play.click(Locator.inside(first, record));
        yield* play.expect(Locator.text("Review recorded")).toExist();
        const [sent] = seen.filter((s) => s.method === "POST");
        expect(sent === undefined ? undefined : bodyOf(sent)).toMatchObject({ approve: false, note: "Too broad." });
      }),
    ),
  );

  it.effect(
    "no optimistic removal: while the export still lists it, its form stays closed; a second submit sends nothing",
    () =>
      run(ok(), (play, seen) =>
        Effect.gen(function* () {
          yield* approveFirst(play);
          yield* play.expect(Locator.text("Review recorded")).toExist();
          yield* play.expect(cards).toHaveCount(2);
          yield* play
            .expect(Locator.text("Your review is recorded. The card leaves when the proposals are read again."))
            .toExist();
          yield* play.expect(Locator.inside(first, record)).toBeDisabled();
          // The control of the failed-send tests' check: a closed form's button carries the attribute.
          yield* play.expect(Locator.inside(first, Locator.and(record, Locator.attr("disabled")))).toExist();
          yield* play.submit(Locator.inside(first, reason));
          expect(seen.filter((s) => s.method === "POST")).toHaveLength(1);
        }),
      ),
  );

  it.effect("incomplete: a line under each missing answer, and nothing is sent", () =>
    run(ok(), (play, seen) =>
      Effect.gen(function* () {
        yield* play.click(Locator.inside(first, record));
        yield* play.expect(Locator.text("Choose approve or reject.")).toExist();
        yield* play.expect(Locator.text("Write your reason.")).toExist();
        yield* play.click(Locator.inside(first, approve));
        yield* play.type(Locator.inside(first, reason), "   ");
        yield* play.click(Locator.inside(first, record));
        yield* play.expect(Locator.text("Choose approve or reject.")).toBeAbsent();
        yield* play.expect(Locator.text("Write your reason.")).toExist();
        expect(seen.filter((s) => s.method === "POST")).toEqual([]);
      }),
    ),
  );

  const refusals: ReadonlyArray<readonly [Verdict, string]> = [
    ["gone", "This proposal no longer exists."],
    ["reviewed", "A colleague reviewed this proposal first. Yours was not recorded."],
    ["full", "This kind's memory is full. The kernel refused the precedent and starts a distillation."],
  ];
  for (const [verdict, words] of refusals) {
    it.effect(`refused (${verdict}): the banner, a refetch, one request, no toast`, () =>
      run(ok(two(), verdict), (play, seen) =>
        Effect.gen(function* () {
          yield* approveFirst(play);
          yield* play.expect(HtmlLocator.role("alert")).toHaveText(`${words}Dismiss`);
          yield* play.expect(Locator.text("Review recorded")).toBeAbsent();
          expect(requests(seen)).toEqual([
            "GET /api/exports/memory",
            "POST /api/inbox/human-verdict",
            "GET /api/exports/memory",
          ]);
        }),
      ),
    );
  }

  it.effect("refused as full: the form stays open, so the same proposal can still be rejected", () => {
    const world = ok(two(), "full");
    return run(world, (play, seen) =>
      Effect.gen(function* () {
        yield* approveFirst(play);
        yield* play
          .expect(HtmlLocator.role("alert"))
          .toHaveText("This kind's memory is full. The kernel refused the precedent and starts a distillation.Dismiss");
        yield* play.expect(Locator.inside(first, Locator.and(record, Locator.attr("disabled")))).toBeAbsent();
        world.verdict = "recorded";
        yield* play.click(Locator.inside(first, HtmlLocator.role("radio", { name: "Reject" })));
        yield* play.click(Locator.inside(first, record));
        yield* play.expect(Locator.text("Review recorded")).toExist();
        const sent = seen.filter((s) => s.method === "POST").map(bodyOf);
        expect(sent).toHaveLength(2);
        expect(sent[1]).toMatchObject({ approve: false, subject: { proposalId: PROPOSAL_A } });
      }),
    );
  });

  for (const verdict of ["bare409", "failed"] as const) {
    it.effect(`the send fails (${verdict}): Not recorded, the form stays open with what was typed`, () =>
      run(ok(two(), verdict), (play, seen) =>
        Effect.gen(function* () {
          yield* approveFirst(play, "Kept as typed.");
          yield* play.expect(Locator.text("Not recorded. The server did not answer as expected. Try again.")).toExist();
          yield* play.expect(Locator.inside(first, reason)).toHaveValue("Kept as typed.");
          // The form is open again: its button is not disabled.
          yield* play.expect(Locator.inside(first, record)).toExist();
          yield* play.expect(Locator.inside(first, Locator.and(record, Locator.attr("disabled")))).toBeAbsent();
          expect(seen.filter((s) => s.method === "POST")).toHaveLength(1);
          expect(requests(seen).filter((r) => r === "GET /api/exports/memory")).toHaveLength(1);
        }),
      ),
    );
  }

  it.effect("nothing awaits review: one sentence", () =>
    run(ok(emptyMemoryJson()), (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role("heading", { name: "Nothing awaits review" })).toExist();
        yield* play.expect(Locator.tag("form")).toBeAbsent();
      }),
    ),
  );

  it.effect("the export fails: The proposals could not be loaded., with Try again", () => {
    const world = ok({ _tag: "nonsense" });
    return run(world, (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role("alert")).toHaveText(/The proposals could not be loaded\./);
        world.memory = two();
        yield* play.click(HtmlLocator.role("button", { name: "Try again" }));
        yield* play.expect(cards).toHaveCount(2);
      }),
    );
  });
});

describe("no question on finance's tabs (REQ-328, REQ-241)", () => {
  it.effect("the whole app as finance on Proposals: no question form, no composer, no request but reads", () => {
    const server = makeServer({ signedIn: accounts.finance });
    return runApp(server, "/finance/proposals", (play, router) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role("heading", { name: "Nothing awaits review" })).toExist();
        for (const route of [AppRoute.FinanceQueue(), AppRoute.FinanceMemory(), AppRoute.FinanceProposals()]) {
          yield* router.push(route);
          yield* play.expect(Locator.className("ask-form")).toBeAbsent();
          yield* play.expect(Locator.className("composer")).toBeAbsent();
          yield* play.expect(HtmlLocator.role("button", { name: /Ask/ })).toBeAbsent();
        }
        expect(server.state.requests.filter((request) => !request.startsWith("GET "))).toEqual([]);
        expect(server.state.requests.some((request) => request.includes("answers"))).toBe(false);
        expect(server.state.requests).toContain("GET /api/exports/memory");
      }),
    );
  });
});
