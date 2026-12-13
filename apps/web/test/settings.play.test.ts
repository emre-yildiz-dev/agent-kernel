/**
 * Agents' settings on `TestHost` (story 62, REQ-241, REQ-243, REQ-252, INV-13, INV-20): the real `SettingsPage` with
 * its real query and Command over `ApiClient`, against a fake server that answers with encoded exports and records
 * every request. A small host stands in for the root: it draws the page with the session's user and anchor date, and
 * has a button that runs `RefetchExports`, as a notice of the update stream does.
 */
import { describe, expect, it } from "@effect/vitest";
import { type Duration, Effect, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator, TestHost, type TestHost as TestHostNs } from "effect/ui/testing";
import { SettingsPage } from "../src/page/settings.js";
import { RefetchExports } from "../src/refresh.js";
import {
  ANCHOR,
  bootstrapOnlyJson,
  confirmedJson,
  ELIF,
  MERT,
  POLICY_HASH,
  QUEUE_BY_ELIF,
  settingsLogJson,
} from "./settingsFixtures.js";
import { fakeServer, json, type Seen } from "./support/fakeServer.js";

/** What the fake server knows; tests flip the fields between steps. */
type World = {
  log: unknown;
  loadFails?: boolean;
  /** How the server answers an operator change, and the export it holds after a 202. */
  post: () => Response;
  afterPost?: unknown;
};

const answer =
  (world: World) =>
  (seen: Seen): Response => {
    if (seen.method === "GET" && seen.path === "/api/exports/settings-log") {
      return world.loadFails === true ? new Response("boom", { status: 500 }) : json(200, world.log);
    }
    if (seen.method === "POST" && seen.path === "/api/inbox/operator-change") {
      const response = world.post();
      if (response.status === 202 && world.afterPost !== undefined) world.log = world.afterPost;
      return response;
    }
    return json(404, {});
  };

const accepted = () => new Response(null, { status: 202 });
const refused =
  (tag: string, status = 409) =>
  () =>
    json(status, { _tag: tag });

const HostMessage = UiSchema.TaggedEnum({ ClickedRefetch: {} });

const hostOf = (userId: string) =>
  Html.component({ name: "SettingsHost", model: Schema.Struct({}), message: HostMessage }).make({
    init: () => ({}),
    update: { ClickedRefetch: ($) => $.run(RefetchExports.make()) },
    view: (h) =>
      h.div.children(
        h.button.attr("type", "button").on("click", HostMessage.ClickedRefetch()).children("Refetch the exports"),
        h.main.class("view").children(SettingsPage(h, { key: "settings", props: { userId, anchorDate: ANCHOR } })),
      ),
  });

type Play = HtmlPlay.HtmlPlay<unknown, unknown, never, unknown>;

const run = <A, E>(
  world: World,
  userId: string,
  body: (play: Play, seen: ReadonlyArray<Seen>) => Effect.Effect<A, E, TestHost.TestHost>,
  options?: { readonly delay?: Duration.Input },
) => {
  const server = fakeServer(answer(world), options?.delay === undefined ? undefined : { delay: options.delay });
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(hostOf(userId), {});
    return yield* body(play as never, server.seen);
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(server.layer, RefetchExports.layer).pipe(Layer.provideMerge(TestHost.layer()))),
  );
};

const ok = (log: unknown = settingsLogJson()): World => ({ log, post: accepted });

const requests = (seen: ReadonlyArray<Seen>) => seen.map((s) => `${s.method} ${s.path}`);
const posts = (seen: ReadonlyArray<Seen>) => seen.filter((s) => s.method !== "GET");

const bodyOf = (seen: Seen): unknown =>
  seen.body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(seen.body.body)) : undefined;

/** Every element of the tree in document order. */
const elementsOf = (node: TestHostNs.TestNode) => Locator.elements(node) as ReadonlyArray<TestHostNs.TestElement>;

const textOf = (play: Play, locator: Locator.Locator) => Locator.textOf(play.root.get(locator));

const card = (name: string) => Locator.attr("data-card", name);
const state = (name: string) => Locator.attr("data-state", name);
const proposeButton = HtmlLocator.role("button", { name: "Propose a change" });
const confirmButton = HtmlLocator.role("button", { name: "Confirm as second person" });
const settingSelect = HtmlLocator.label("Setting");
const valueInput = HtmlLocator.label("New value");
const whyInput = HtmlLocator.label("Why");
const confirmWhy = HtmlLocator.label("Why you confirm");
const sendPropose = HtmlLocator.role("button", { name: "Propose change" });
const sendConfirm = HtmlLocator.role("button", { name: "Confirm change" });

/** Settles the Commands and the fake server's answers. */
const settle = Effect.gen(function* () {
  yield* TestHost.settle;
  yield* TestClock.adjust("10 millis");
  yield* TestHost.settle;
});

describe("Agents' settings: render (REQ-252, REQ-243)", () => {
  it.effect("the current settings, the waiting change with a confirm button, the log newest last, names as sent", () =>
    run(ok(), MERT, (play, seen) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role("heading", { name: "Agents' settings" })).toExist();
        yield* play.expect(HtmlLocator.role("tab", { name: "Settings" })).toHaveAttribute("aria-selected", "true");

        // The waiting change: person tone, the proposer's name, a confirm button for Mert.
        yield* play.expect(state("proposed")).toHaveAttribute("data-tone", "person");
        expect(textOf(play, state("proposed"))).toContain("Waiting for a second person");
        expect(textOf(play, state("proposed"))).toContain("Elif Şahin, working day 12, Fri 11 Dec 2026");
        expect(textOf(play, state("proposed"))).toContain("11 Dec 2026, 14:37 UTC");
        yield* play.expect(confirmButton).toExist();

        // The current settings: words for known names, values as sent, the last change with its name.
        const settings = textOf(play, card("settings"));
        expect(settings).toContain("Queue capacity");
        expect(settings).toContain("60 proposed");
        expect(settings).toContain("0,85");
        expect(settings).toContain("Working day 13, Mon 14 Dec 2026, Mert Kaya");
        expect(settings).toContain('{"defaultMicroUsd":50000,"byIdentity":{"analyst":12000}}');
        expect(settings).toContain("2.350 µUSD");
        expect(settings).toContain("Policy version 2");
        const hash = play.root.get(Locator.text(POLICY_HASH.slice(0, 12))) as TestHostNs.TestElement;
        expect(hash.attrs.title).toBe(POLICY_HASH);
        yield* play.expect(Locator.attr("aria-label", "Trust labels")).toExist();
        yield* play.expect(Locator.text("Current settings", { exact: true })).toHaveCount(1);

        // The log: ONE first-settings card naming the seed users, then Mert's applied change. No proposed one.
        yield* play.expect(state("bootstrap")).toHaveCount(1);
        expect(textOf(play, state("bootstrap"))).toContain("Elif Şahin, operator. Mert Kaya, operator");
        yield* play.expect(state("applied")).toHaveCount(1);
        expect(textOf(play, state("applied"))).toContain("Intake passes at");
        expect(textOf(play, state("applied"))).toContain("Mert Kaya");

        // Only reads.
        expect(posts(seen)).toEqual([]);
        expect(requests(seen)).toEqual(["GET /api/exports/settings-log"]);
      }),
    ),
  );

  it.effect("REQ-243: mockup 07's regions in order, the composer at the foot", () =>
    run(ok(), MERT, (play) =>
      Effect.gen(function* () {
        yield* play.expect(confirmButton).toExist();
        const all = elementsOf(play.root.get(Locator.className("view")) as TestHostNs.TestNode);
        const at = (match: (el: TestHostNs.TestElement) => boolean) => all.findIndex(match);
        const order = [
          at((el) => (el.attrs.class ?? "").split(" ").includes("view-head")),
          at((el) => el.attrs["data-state"] === "proposed"),
          at((el) => el.attrs["data-card"] === "settings"),
          at((el) => el.tag === "h2" && Locator.textOf(el) === "Change log, newest last"),
          at((el) => el.attrs["data-state"] === "bootstrap"),
          at((el) => el.attrs["data-state"] === "applied"),
          at((el) => (el.attrs.class ?? "").split(" ").includes("composer")),
        ];
        expect(order.every((index) => index >= 0)).toBe(true);
        expect([...order].sort((a, b) => a - b)).toEqual(order);
        // The sections switch sits in the view head.
        expect(textOf(play, Locator.className("view-head"))).toContain("SettingsBundlesModels");
      }),
    ),
  );

  it.effect("the proposer's view: no confirm button, a person banner that says why", () =>
    run(ok(), ELIF, (play) =>
      Effect.gen(function* () {
        yield* play.expect(state("proposed")).toExist();
        yield* play.expect(confirmButton).toBeAbsent();
        expect(textOf(play, state("proposed"))).toContain("You, Elif Şahin");
        yield* play.expect(Locator.text("You proposed this change. A different operator must confirm it.")).toExist();
      }),
    ),
  );

  it.effect("loading: skeleton, no composer; could not load: a reject banner and Try again, no composer", () => {
    const world: World = { ...ok(), loadFails: true };
    return run(
      world,
      MERT,
      (play, seen) =>
        Effect.gen(function* () {
          yield* play.expect(HtmlLocator.role("status", { name: "Loading the settings" })).toExist();
          yield* play.expect(proposeButton).toBeAbsent();
          yield* TestClock.adjust("1 second");
          yield* TestHost.settle;
          yield* play.expect(Locator.text("The settings could not be loaded.")).toExist();
          yield* play.expect(proposeButton).toBeAbsent();
          world.loadFails = false;
          yield* play.click("Try again");
          yield* TestClock.adjust("1 second");
          yield* TestHost.settle;
          yield* play.expect(proposeButton).toExist();
          expect(requests(seen)).toEqual(["GET /api/exports/settings-log", "GET /api/exports/settings-log"]);
        }),
      { delay: "1 second" },
    );
  });

  it.effect("empty: the first-settings card and 'No operator change yet'", () =>
    run(ok(bootstrapOnlyJson()), MERT, (play) =>
      Effect.gen(function* () {
        yield* play.expect(state("bootstrap")).toHaveCount(1);
        yield* play
          .expect(Locator.text("No operator change yet. Each change appears here with who, when and why."))
          .toExist();
        yield* play.expect(state("proposed")).toBeAbsent();
        // No suggestion and no policy version: no line, never a zero.
        yield* play.expect(Locator.attr("data-part", "suggested-budgets")).toBeAbsent();
        yield* play.expect(Locator.attr("data-part", "policy")).toBeAbsent();
      }),
    ),
  );
});

describe("Agents' settings: sections (REQ-243, REQ-241)", () => {
  it.effect("Bundles and Models switch without a request; no composer on Bundles; nothing publishes a bundle", () =>
    run(ok(), MERT, (play, seen) =>
      Effect.gen(function* () {
        yield* play.expect(proposeButton).toExist();
        yield* play.click(HtmlLocator.role("tab", { name: "Bundles" }));
        yield* play.expect(card("bundles")).toExist();
        expect(textOf(play, card("bundles"))).toContain("deepseek-v4.1-flash on opencode-go");
        yield* play.expect(proposeButton).toBeAbsent();
        yield* play.click(HtmlLocator.role("tab", { name: "Models" }));
        yield* play.expect(card("models")).toExist();
        // Each card names itself once: the table's caption is its title.
        yield* play.expect(Locator.text("Model references", { exact: true })).toHaveCount(1);
        const models = textOf(play, card("models"));
        expect(models).toContain("kimi-k3.1-pro");
        expect(models).toContain("32.768");
        expect(models).toContain("not in the price list");
        expect(models).toContain("In its bundle");
        yield* play.expect(proposeButton).toExist();
        yield* play.click(HtmlLocator.role("button", { name: "See Bundles" }));
        yield* play.expect(Locator.text("Student versions", { exact: true })).toHaveCount(1);
        yield* play.expect(card("bundles")).toExist();
        expect(posts(seen)).toEqual([]);
        expect(requests(seen)).toEqual(["GET /api/exports/settings-log"]);
      }),
    ),
  );
});

/** Opens the composer and fills it. */
const fillPropose = (play: Play, setting: string, value: string | undefined, why: string) =>
  Effect.gen(function* () {
    yield* play.click(proposeButton);
    yield* play.change(settingSelect, setting);
    if (value !== undefined) yield* play.type(valueInput, value);
    yield* play.type(whyInput, why);
  });

describe("Agents' settings: propose (REQ-252, REQ-241, INV-13)", () => {
  it.effect("the setting list holds current settings and the three model references, none that is not a setting", () =>
    run(ok(), MERT, (play) =>
      Effect.gen(function* () {
        yield* play.click(proposeButton);
        const values = Locator.all(play.root.get(settingSelect), Locator.tag("option")).map(
          (node) => (node as TestHostNs.TestElement).attrs.value,
        );
        expect(values).toEqual([
          "",
          "intakeThreshold",
          "queueCapacity",
          "runBudgets",
          "teacherModel",
          "scoringModel",
          "analystModel",
        ]);
        for (const name of ["policy", "mode", "anchorDate", "workingDay", "bundle", "user", "priceList"]) {
          expect(values).not.toContain(name);
        }
        // Choosing a setting prefills its current value as JSON and says what it is now.
        yield* play.change(settingSelect, "queueCapacity");
        yield* play.expect(valueInput).toHaveValue("90");
        yield* play.expect(Locator.text("Now: 90")).toExist();
        yield* play.change(settingSelect, "teacherModel");
        yield* play.expect(valueInput).toHaveValue('{"provider":"opencode-go","modelId":"kimi-k3.1-pro"}');
      }),
    ),
  );

  it.effect(
    "one Propose {setting, value, why}; toast 'Change proposed'; the form closes; values move only on the refetch",
    () => {
      const world = ok();
      return run(world, MERT, (play, seen) =>
        Effect.gen(function* () {
          yield* fillPropose(play, "queueCapacity", "121", "More receipts judged a day.");
          yield* play.click(sendPropose);
          yield* settle;
          expect(posts(seen).map((s) => `${s.method} ${s.path}`)).toEqual(["POST /api/inbox/operator-change"]);
          expect(bodyOf(posts(seen)[0] as Seen)).toEqual({
            _tag: "Propose",
            setting: "queueCapacity",
            value: 121,
            why: "More receipts judged a day.",
          });
          yield* play.expect(Locator.text("Change proposed")).toExist();
          yield* play.expect(sendPropose).toBeAbsent();
          yield* play.expect(proposeButton).toExist();
          // INV-13: the export did not change, so the value did not either.
          expect(textOf(play, card("settings"))).toContain("Queue capacity");
          expect(textOf(play, card("settings"))).not.toContain("121");
          // The refetch followed the send.
          expect(requests(seen).filter((r) => r === "GET /api/exports/settings-log").length).toBe(2);
          // The success toast leaves after 4 seconds.
          yield* TestClock.adjust("3 seconds");
          yield* TestHost.settle;
          yield* play.expect(Locator.text("Change proposed")).toExist();
          yield* TestClock.adjust("1 second");
          yield* TestHost.settle;
          yield* play.expect(Locator.text("Change proposed")).toBeAbsent();
        }),
      );
    },
  );

  it.effect("409 ConfirmationMissing: recorded and waiting; the toast says it waits for a second person", () => {
    const world: World = { ...ok(), post: refused("ConfirmationMissing") };
    return run(world, MERT, (play, seen) =>
      Effect.gen(function* () {
        yield* fillPropose(play, "queueCapacity", "60", "Fewer receipts this week.");
        yield* play.click(sendPropose);
        yield* settle;
        expect(posts(seen).length).toBe(1);
        yield* play.expect(Locator.text("Change proposed. It waits for a second person.")).toExist();
        yield* play.expect(sendPropose).toBeAbsent();
      }),
    );
  });

  it.effect("invalid: a value that is not JSON or an empty why shows under the field, nothing is sent", () =>
    run(ok(), MERT, (play, seen) =>
      Effect.gen(function* () {
        yield* fillPropose(play, "intakeThreshold", "0,90", "   ");
        yield* play.click(sendPropose);
        yield* settle;
        yield* play.expect(Locator.text("Write why. It is recorded as written.")).toExist();
        yield* play.expect(valueInput).toHaveAttribute("aria-invalid", "true");
        yield* play.expect(whyInput).toHaveAttribute("aria-invalid", "true");
        yield* play.expect(valueInput).toBeFocused();
        expect(posts(seen)).toEqual([]);
      }),
    ),
  );

  for (const [tag, status, words] of [
    ["UnknownSetting", 422, "Not proposed. The kernel has no setting of this name."],
    ["ValueRefused", 422, "Not proposed. The setting does not take this value."],
    ["SettingIsFixed", 409, "Not proposed. This setting is fixed for the database's life."],
    ["ModeMismatch", 409, "Not proposed. The change does not fit this database's mode."],
  ] as const) {
    it.effect(`${status} ${tag}: the composer keeps the text and names the refusal in words`, () => {
      const world: World = { ...ok(), post: refused(tag, status) };
      return run(world, MERT, (play, seen) =>
        Effect.gen(function* () {
          yield* fillPropose(play, "queueCapacity", "-1", "Try it.");
          yield* play.click(sendPropose);
          yield* settle;
          expect(posts(seen).length).toBe(1);
          yield* play.expect(Locator.text(words)).toExist();
          yield* play.expect(valueInput).toHaveValue("-1");
          yield* play.expect(whyInput).toHaveValue("Try it.");
          yield* play.expect(Locator.text("Change proposed")).toBeAbsent();
        }),
      );
    });
  }

  it.effect("offline: the composer keeps the text and says the server could not be reached", () => {
    const world: World = { ...ok(), post: () => Response.error() };
    return run(world, MERT, (play) =>
      Effect.gen(function* () {
        yield* fillPropose(play, "queueCapacity", "70", "Try it.");
        yield* play.click(sendPropose);
        yield* settle;
        yield* play.expect(Locator.text("Not proposed. The server")).toExist();
        yield* play.expect(whyInput).toHaveValue("Try it.");
      }),
    );
  });

  it.effect("a second press while the send is in flight sends nothing more; Cancel sends nothing", () => {
    const world = ok();
    return run(
      world,
      MERT,
      (play, seen) =>
        Effect.gen(function* () {
          yield* TestClock.adjust("1 second");
          yield* TestHost.settle;
          yield* fillPropose(play, "queueCapacity", "100", "More.");
          yield* play.submit(whyInput);
          yield* TestHost.settle;
          yield* play.expect(HtmlLocator.role("button", { name: "Proposing" })).toBeDisabled();
          yield* play.submit(whyInput);
          yield* TestClock.adjust("1 second");
          yield* TestHost.settle;
          expect(posts(seen).length).toBe(1);
          yield* TestClock.adjust("2 seconds");
          yield* TestHost.settle;
          // Cancel: nothing sent.
          yield* play.click(proposeButton);
          yield* play.click(HtmlLocator.role("button", { name: "Cancel" }));
          yield* play.expect(sendPropose).toBeAbsent();
          expect(posts(seen).length).toBe(1);
        }),
      { delay: "1 second" },
    );
  });
});

describe("Agents' settings: confirm as second person (REQ-252, REQ-241, INV-13)", () => {
  it.effect(
    "REQ-252: Mert confirms Elif's change: one Confirm; after the refetch the log shows it applied with both names",
    () => {
      const world: World = { ...ok(), afterPost: confirmedJson() };
      return run(world, MERT, (play, seen) =>
        Effect.gen(function* () {
          yield* play.click(confirmButton);
          yield* play.expect(HtmlLocator.role("heading", { name: "Confirm this change as second person?" })).toExist();
          expect(textOf(play, card("confirm"))).toContain("Zeynep is on leave this week.");
          yield* play.expect(HtmlLocator.role("button", { name: "Cancel" })).toHaveAttribute("autofocus", "");
          yield* play.type(confirmWhy, "Agreed with the finance team for this week.");
          yield* play.click(sendConfirm);
          yield* settle;
          expect(posts(seen).length).toBe(1);
          expect(bodyOf(posts(seen)[0] as Seen)).toEqual({
            _tag: "Confirm",
            changeId: QUEUE_BY_ELIF,
            why: "Agreed with the finance team for this week.",
          });
          yield* play.expect(Locator.text("Change confirmed")).toExist();
          yield* play.expect(card("confirm")).toBeAbsent();
          // After the refetch: no waiting card, the value as sent, the change in the log with both names.
          yield* play.expect(state("proposed")).toBeAbsent();
          const applied = Locator.all(play.root.get(Locator.className("view")), state("applied")).map((n) =>
            Locator.textOf(n),
          );
          // Drawn by applied time: the confirmed change is the newest card, though it was proposed first.
          expect(applied.length).toBe(3);
          expect(applied[2]).toContain("Queue capacity");
          expect(applied[2]).toContain("Elif Şahin");
          expect(applied[2]).toContain("Confirmed byMert Kaya");
          expect(textOf(play, card("settings"))).toContain("Elif Şahin and Mert Kaya");
          expect(textOf(play, card("settings"))).not.toContain("proposed");
        }),
      );
    },
  );

  it.effect("409 ConfirmerIsProposer: the dialog closes and a reject banner says the proposer cannot confirm", () => {
    const world: World = { ...ok(), post: refused("ConfirmerIsProposer") };
    return run(world, MERT, (play, seen) =>
      Effect.gen(function* () {
        yield* play.click(confirmButton);
        yield* play.type(confirmWhy, "Mine.");
        yield* play.click(sendConfirm);
        yield* settle;
        expect(posts(seen).length).toBe(1);
        yield* play.expect(card("confirm")).toBeAbsent();
        yield* play.expect(Locator.text("Not confirmed. The proposer of a change cannot confirm it.")).toExist();
      }),
    );
  });

  for (const [tag, status, words] of [
    ["ChangeAlreadyApplied", 409, "Not confirmed. The change is already applied."],
    ["ChangeNotFound", 404, "Not confirmed. No change has this id."],
  ] as const) {
    it.effect(`${status} ${tag}: the dialog keeps the why and names the refusal`, () => {
      const world: World = { ...ok(), post: refused(tag, status) };
      return run(world, MERT, (play) =>
        Effect.gen(function* () {
          yield* play.click(confirmButton);
          yield* play.type(confirmWhy, "Checked.");
          yield* play.click(sendConfirm);
          yield* settle;
          yield* play.expect(Locator.text(words)).toExist();
          yield* play.expect(confirmWhy).toHaveValue("Checked.");
        }),
      );
    });
  }

  it.effect("an empty why: its line under the field, nothing sent; Cancel closes and sends nothing", () =>
    run(ok(), MERT, (play, seen) =>
      Effect.gen(function* () {
        yield* play.click(confirmButton);
        yield* play.click(sendConfirm);
        yield* play.expect(Locator.text("Write why you confirm. It is recorded as written.")).toExist();
        yield* play.click(HtmlLocator.role("button", { name: "Cancel" }));
        yield* play.expect(card("confirm")).toBeAbsent();
        yield* settle;
        expect(posts(seen)).toEqual([]);
      }),
    ),
  );
});

describe("Agents' settings: a toast redraws no form (story 64)", () => {
  const dismiss = HtmlLocator.role("button", { name: "Dismiss" });

  /** The control the locator finds, and its value, must be the same node before and after. */
  const keeps = (
    play: Play,
    locator: Locator.Locator,
    value: string,
    act: Effect.Effect<void, unknown, TestHost.TestHost>,
  ) =>
    Effect.gen(function* () {
      const before = play.root.get(locator);
      yield* act;
      expect(play.root.get(locator)).toBe(before);
      yield* play.expect(locator).toHaveValue(value);
    });

  /** Proposes a change, so a success toast shows; the export is unchanged, so the waiting card stays. */
  const raiseToast = (play: Play) =>
    Effect.gen(function* () {
      yield* fillPropose(play, "queueCapacity", "121", "More receipts judged a day.");
      yield* play.click(sendPropose);
      yield* settle;
      yield* play.expect(Locator.text("Change proposed")).toExist();
    });

  const expire = Effect.gen(function* () {
    yield* TestClock.adjust("4 seconds");
    yield* TestHost.settle;
  });

  it.effect("a toast that expires keeps the open composer's textarea, its node and its text", () =>
    run(ok(), MERT, (play) =>
      Effect.gen(function* () {
        yield* raiseToast(play);
        yield* fillPropose(play, "queueCapacity", "70", "Typed while the toast shows.");
        yield* keeps(play, whyInput, "Typed while the toast shows.", expire);
        yield* play.expect(Locator.text("Change proposed")).toBeAbsent();
      }),
    ),
  );

  it.effect("a toast dismissed keeps the open composer's textarea, its node and its text", () =>
    run(ok(), MERT, (play) =>
      Effect.gen(function* () {
        yield* raiseToast(play);
        yield* fillPropose(play, "queueCapacity", "70", "Typed before the dismiss.");
        yield* keeps(play, whyInput, "Typed before the dismiss.", play.click(dismiss));
        yield* play.expect(Locator.text("Change proposed")).toBeAbsent();
      }),
    ),
  );

  it.effect("a toast that arrives keeps the open composer's textarea, its node and its text", () =>
    run(ok(), MERT, (play) =>
      Effect.gen(function* () {
        yield* fillPropose(play, "queueCapacity", "70", "Typed before the toast.");
        yield* play.click(confirmButton);
        yield* play.type(confirmWhy, "Agreed.");
        yield* keeps(
          play,
          whyInput,
          "Typed before the toast.",
          Effect.gen(function* () {
            yield* play.click(sendConfirm);
            yield* settle;
            yield* play.expect(Locator.text("Change confirmed")).toExist();
          }),
        );
      }),
    ),
  );

  it.effect("a toast dismissed or expired keeps the confirm dialog's why, its node and its text", () =>
    run(ok(), MERT, (play) =>
      Effect.gen(function* () {
        yield* raiseToast(play);
        yield* play.click(confirmButton);
        yield* play.type(confirmWhy, "Checked twice.");
        yield* keeps(play, confirmWhy, "Checked twice.", play.click(dismiss));
        yield* play.expect(Locator.text("Change proposed")).toBeAbsent();
        yield* play.click(HtmlLocator.role("button", { name: "Cancel" }));
        yield* raiseToast(play);
        yield* play.click(confirmButton);
        yield* play.type(confirmWhy, "Checked again.");
        yield* keeps(play, confirmWhy, "Checked again.", expire);
        yield* play.expect(Locator.text("Change proposed")).toBeAbsent();
      }),
    ),
  );
});
