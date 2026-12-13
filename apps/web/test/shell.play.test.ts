/**
 * The shell, the whole app run for real (REQ-241, REQ-242, REQ-243, REQ-244, REQ-426, REQ-479): the real `App` under
 * `Router.memory` over a scripted server (`support/appWorld.ts`). Sign-in by role, the guard, the simulation bar, the
 * tabs, the user menu and the requests the shell makes.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { HtmlLocator } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { AppRoute } from "../src/routes.js";
import {
  type Account,
  accounts,
  dropStreams,
  makeServer,
  PASSWORD,
  runApp,
  type Server,
  urlOf,
} from "./support/appWorld.js";

const nameField = HtmlLocator.label("Name");
const passwordField = HtmlLocator.label("Password");
const signInButton = HtmlLocator.role("button", { name: "Sign in" });
const signInHeading = HtmlLocator.role("heading", { name: "Sign in" });
const simBar = Locator.className("sim-bar");
const tab = (name: string) => HtmlLocator.role("tab", { name });
const userMenuTrigger = (account: Account) => HtmlLocator.role("button", { name: account.name });
const signOutItem = HtmlLocator.role("menuitem", { name: "Sign out" });

type Play = Parameters<Parameters<typeof runApp>[2]>[0];

const signIn = (play: Play, account: Account, password = PASSWORD) =>
  Effect.gen(function* () {
    yield* play.type(nameField, account.name);
    yield* play.type(passwordField, password);
    yield* play.click(signInButton);
  });

const signOut = (play: Play, account: Account) =>
  Effect.gen(function* () {
    yield* play.click(userMenuTrigger(account));
    yield* play.click(signOutItem);
  });

const landing = [
  {
    account: accounts.employee,
    url: "/chat",
    tabs: [] as ReadonlyArray<string>,
    surfaceName: null,
    empty: "Chat",
  },
  {
    account: accounts.finance,
    url: "/finance/queue",
    tabs: ["Queue", "Proposals", "Memory"],
    surfaceName: "Finance",
    // The queue is built (story 43): with no queue drawn yet it says so.
    empty: "No queue yet",
  },
  {
    account: accounts.operator,
    url: "/console/trace",
    tabs: ["Run trace", "Energy", "Cost", "Evals", "Agents' settings", "Memory", "Incident drill"],
    surfaceName: "Operator console",
    // The run trace is built (story 33): with no job chosen it asks for one.
    empty: "Choose a job",
  },
] as const;

describe("sign-in by role (REQ-244)", () => {
  for (const { account, url, tabs, surfaceName, empty } of landing) {
    it.effect(`${account.role} lands on ${url} with that surface's tabs only`, () => {
      const server = makeServer();
      return runApp(server, "/sign-in", (play, router) =>
        Effect.gen(function* () {
          yield* signIn(play, account);
          yield* play.expect(HtmlLocator.role("heading", { name: empty })).toExist();
          expect(urlOf(router)).toBe(url);
          yield* play.expect(HtmlLocator.role("tab")).toHaveCount(tabs.length);
          for (const name of tabs) yield* play.expect(tab(name)).toExist();
          if (tabs.length > 0) yield* play.expect(tab(tabs[0] ?? "")).toHaveAttribute("aria-selected", "true");
          yield* play.expect(userMenuTrigger(account)).toExist();
          if (surfaceName === null) yield* play.expect(Locator.className("surface-name")).toBeAbsent();
          else yield* play.expect(Locator.className("surface-name")).toHaveText(surfaceName);
          yield* play.expect(Locator.className("app")).toHaveAttribute("data-surface", account.role);
          // The role came from the server's answer: the form sent a name and a password, nothing else.
          expect(server.state.signIns).toEqual([{ name: account.name, password: PASSWORD }]);
        }),
      );
    });
  }

  it.effect("a tab leads to its screen and is selected there; the trace of a job keeps Run trace selected", () => {
    const server = makeServer({ signedIn: accounts.operator });
    return runApp(server, "/console/trace", (play, router) =>
      Effect.gen(function* () {
        yield* play.expect(tab("Energy")).toHaveAttribute("href", "/console/energy");
        yield* router.push(AppRoute.ConsoleEnergy());
        yield* play.expect(tab("Energy")).toHaveAttribute("aria-selected", "true");
        yield* play.expect(tab("Run trace")).toHaveAttribute("aria-selected", "false");
        yield* play.expect(HtmlLocator.role("heading", { name: "Energy per decision" })).toExist();
        yield* router.push(AppRoute.ConsoleTraceJob({ params: { jobId: "01890a5d-ac96-774b-bcce-b302099a8057" } }));
        yield* play.expect(tab("Run trace")).toHaveAttribute("aria-selected", "true");
        expect(urlOf(router)).toBe("/console/trace/01890a5d-ac96-774b-bcce-b302099a8057");
      }),
    );
  });
});

const everyRoute = [
  "/",
  "/chat",
  "/finance/queue",
  "/finance/proposals",
  "/finance/memory",
  "/console/trace",
  "/console/trace/01890a5d-ac96-774b-bcce-b302099a8057",
  "/console/energy",
  "/console/cost",
  "/console/evals",
  "/console/settings",
  "/console/memory",
  "/console/drill",
  "/no/such/page",
];

describe("the guard (REQ-426)", () => {
  for (const url of everyRoute) {
    it.effect(`no session on ${url}: the sign-in screen`, () => {
      const server = makeServer();
      return runApp(server, url, (play, router) =>
        Effect.gen(function* () {
          yield* play.expect(signInHeading).toExist();
          yield* play.expect(nameField).toExist();
          expect(urlOf(router)).toBe("/sign-in");
          yield* play.expect(simBar).toBeAbsent();
          yield* play.expect(HtmlLocator.role("tab")).toHaveCount(0);
        }),
      );
    });
  }

  it.effect(
    "the session cannot be asked: a banner with Try again, no redirect, and trying again asks once more",
    () => {
      const server = makeServer({ signedIn: accounts.operator, down: new Set(["GET /api/exports/session"]) });
      return runApp(server, "/console/energy", (play, router) =>
        Effect.gen(function* () {
          yield* play.expect(HtmlLocator.role("alert")).toHaveText(/The server could not be reached\./);
          expect(urlOf(router)).toBe("/console/energy");
          yield* play.expect(nameField).toBeAbsent();
          yield* play.expect(Locator.className("app-bar")).toBeAbsent();
          expect(server.state.requests).toEqual(["GET /api/exports/session"]);
          server.state.down.clear();
          yield* play.click(HtmlLocator.role("button", { name: "Try again" }));
          yield* play.expect(HtmlLocator.role("heading", { name: "Energy per decision" })).toExist();
          expect(urlOf(router)).toBe("/console/energy");
        }),
      );
    },
  );

  it.effect("a finance session on /console/energy is replaced by /finance/queue; no forbidden page", () => {
    const server = makeServer({ signedIn: accounts.finance });
    return runApp(server, "/console/energy", (play, router) =>
      Effect.gen(function* () {
        yield* play.expect(tab("Queue")).toHaveAttribute("aria-selected", "true");
        expect(urlOf(router)).toBe("/finance/queue");
        yield* play.expect(Locator.text("forbidden")).toBeAbsent();
        // Pushed to another surface later, the same.
        yield* router.push(AppRoute.ConsoleCost());
        yield* play.expect(tab("Queue")).toHaveAttribute("aria-selected", "true");
        expect(urlOf(router)).toBe("/finance/queue");
      }),
    );
  });

  it.effect("a signed-in person on /sign-in or / goes to their first screen", () => {
    const server = makeServer({ signedIn: accounts.employee });
    return runApp(server, "/sign-in", (play, router) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role("heading", { name: "Chat" })).toExist();
        expect(urlOf(router)).toBe("/chat");
        yield* router.push(AppRoute.Index());
        yield* play.expect(HtmlLocator.role("heading", { name: "Chat" })).toExist();
        expect(urlOf(router)).toBe("/chat");
      }),
    );
  });
});

describe("the simulation bar (REQ-242, REQ-479)", () => {
  it.effect(
    "simulation: on every signed-in screen, the working day with its date, and that the date is simulated",
    () => {
      const server = makeServer({ signedIn: accounts.operator, mode: "simulation", anchorDate: "2026-11-26" });
      return runApp(server, "/console/trace", (play, router) =>
        Effect.gen(function* () {
          for (const route of [AppRoute.ConsoleTrace(), AppRoute.ConsoleEnergy(), AppRoute.ConsoleDrill()]) {
            yield* router.push(route);
            yield* play.expect(simBar).toHaveText(/^Simulation\s*Working day 6, Thu 3 Dec 2026 \(simulated date\)\./);
          }
          yield* play.expect(HtmlLocator.role("note")).toExist();
        }),
      );
    },
  );

  it.effect(
    "the bar sits above the app bar, the app bar above the tabs, the tabs above the view (mockups 01 to 03)",
    () => {
      const server = makeServer({ signedIn: accounts.finance });
      return runApp(server, "/finance/queue", (play) =>
        Effect.gen(function* () {
          const app = play.root.get(Locator.className("app")) as TestHost.TestElement;
          const classes = app.children.flatMap((child) => (child._tag === "Element" ? [child.attrs.class] : []));
          expect(classes).toEqual(["sim-bar", "app-bar", "tabs", "view"]);
        }),
      );
    },
  );

  it.effect("live: no simulation bar on any screen", () => {
    const server = makeServer({ signedIn: accounts.finance, mode: "live" });
    return runApp(server, "/finance/queue", (play, router) =>
      Effect.gen(function* () {
        yield* play.expect(tab("Queue")).toExist();
        yield* play.expect(simBar).toBeAbsent();
        yield* router.push(AppRoute.FinanceMemory());
        yield* play.expect(tab("Memory")).toHaveAttribute("aria-selected", "true");
        yield* play.expect(simBar).toBeAbsent();
      }),
    );
  });

  it.effect("the sign-in screen never has one, on a simulation database too", () => {
    const server = makeServer({ mode: "simulation" });
    return runApp(server, "/sign-in", (play) =>
      Effect.gen(function* () {
        yield* play.expect(nameField).toExist();
        yield* play.expect(simBar).toBeAbsent();
      }),
    );
  });
});

/** Only the shell's own calls: sign-in, sign-out, and reads. */
const allowed = new Set([
  "POST /api/auth/sign-in",
  "POST /api/auth/sign-out",
  "GET /api/exports/session",
  "GET /api/exports/updates",
  // The run trace's rail (story 33) and the employee chat (story 32): reads.
  "GET /api/exports/jobs",
  // Agents' settings (story 62): its export, read.
  "GET /api/exports/settings-log",
  // Finance's queue (story 43): a read.
  "GET /api/exports/finance-queue",
  // Evals (story 55): its export, read.
  "GET /api/exports/evals",
  // Cost (story 45): the cost export, and the energy export for its question rows: reads.
  "GET /api/exports/cost",
  // The energy screen (story 44): a read.
  "GET /api/exports/energy",
  // Memory and finance's Proposals (story 61): a read.
  "GET /api/exports/memory",
  // The incident drill (story 56): the drill export, and the evals export already listed above (REQ-568).
  "GET /api/exports/drill",
]);

describe("the shell's requests (REQ-241)", () => {
  const walk = (server: Server, account: Account, tabs: ReadonlyArray<AppRoute>) =>
    runApp(server, "/sign-in", (play, router) =>
      Effect.gen(function* () {
        yield* signIn(play, account);
        yield* play.expect(userMenuTrigger(account)).toExist();
        for (const route of tabs) {
          yield* router.push(route);
          yield* play.expect(userMenuTrigger(account)).toExist();
        }
        yield* signOut(play, account);
        yield* play.expect(nameField).toExist();
        expect(urlOf(router)).toBe("/sign-in");
      }),
    );

  it.effect("sign in, open every tab, sign out: sign-in, sign-out and reads only; no in-message endpoint", () =>
    Effect.gen(function* () {
      const operator = makeServer();
      yield* walk(operator, accounts.operator, [
        AppRoute.ConsoleTrace(),
        AppRoute.ConsoleEnergy(),
        AppRoute.ConsoleCost(),
        AppRoute.ConsoleEvals(),
        AppRoute.ConsoleSettings(),
        AppRoute.ConsoleMemory(),
        AppRoute.ConsoleDrill(),
      ]);
      const finance = makeServer();
      yield* walk(finance, accounts.finance, [
        AppRoute.FinanceQueue(),
        AppRoute.FinanceProposals(),
        AppRoute.FinanceMemory(),
      ]);
      const employee = makeServer();
      yield* walk(employee, accounts.employee, [AppRoute.Chat()]);
      for (const server of [operator, finance, employee]) {
        expect(server.state.requests.filter((request) => !allowed.has(request))).toEqual([]);
        expect(server.state.requests.filter((request) => request.startsWith("POST "))).toEqual([
          "POST /api/auth/sign-in",
          "POST /api/auth/sign-out",
        ]);
        expect(server.state.requests.some((request) => request.includes("/api/inbox/"))).toBe(false);
        // The update stream is opened only while someone is signed in.
        expect(server.state.requests).toContain("GET /api/exports/updates");
        expect(server.state.signedIn).toBeUndefined();
      }
    }),
  );

  it.effect("nobody signed in: the sign-in screen opens no update stream", () => {
    const server = makeServer();
    return runApp(server, "/console/energy", (play) =>
      Effect.gen(function* () {
        yield* play.expect(nameField).toExist();
        expect(server.state.requests).toEqual(["GET /api/exports/session"]);
      }),
    );
  });
});

describe("the user menu", () => {
  it.effect("signing out lands on the sign-in screen, which says the session ended", () => {
    const server = makeServer({ signedIn: accounts.finance });
    return runApp(server, "/finance/proposals", (play, router) =>
      Effect.gen(function* () {
        yield* signOut(play, accounts.finance);
        yield* play.expect(Locator.text("Your session ended. Sign in again to continue.")).toExist();
        expect(urlOf(router)).toBe("/sign-in");
        yield* play.expect(userMenuTrigger(accounts.finance)).toBeAbsent();
        yield* play.expect(simBar).toBeAbsent();
      }),
    );
  });

  it.effect("a sign-out the server refuses keeps the person signed in, and the shell says so", () => {
    const server = makeServer({ signedIn: accounts.operator, signOutFails: true });
    return runApp(server, "/console/cost", (play, router) =>
      Effect.gen(function* () {
        yield* signOut(play, accounts.operator);
        yield* play.expect(HtmlLocator.role("alert")).toHaveText(/The sign-out failed\. You are still signed in\./);
        expect(urlOf(router)).toBe("/console/cost");
        yield* play.expect(userMenuTrigger(accounts.operator)).toExist();
        server.state.signOutFails = false;
        yield* play.click(HtmlLocator.role("button", { name: "Try again" }));
        yield* play.expect(nameField).toExist();
        expect(urlOf(router)).toBe("/sign-in");
      }),
    );
  });

  it.effect(
    "a session that ends on the server: the stream drops, the session answers 401, the sign-in screen says so",
    () => {
      const server = makeServer({ signedIn: accounts.employee });
      return runApp(server, "/chat", (play, router) =>
        Effect.gen(function* () {
          yield* play.expect(HtmlLocator.role("status", { name: "Live updates: Live" })).toExist();
          // The cookie expired: the server knows nobody, and the open stream drops.
          server.state.signedIn = undefined;
          dropStreams(server.state);
          yield* Effect.promise(() => new Promise<void>((resume) => setTimeout(resume, 20)));
          yield* TestHost.settle;
          yield* play.expect(nameField).toExist();
          yield* play.expect(Locator.text("Your session ended. Sign in again to continue.")).toExist();
          expect(urlOf(router)).toBe("/sign-in");
          yield* play.expect(userMenuTrigger(accounts.employee)).toBeAbsent();
        }),
      );
    },
  );

  it.effect("a sign-out while the server is unreachable keeps the shell and says so; the retry signs out", () => {
    const server = makeServer({ signedIn: accounts.operator });
    return runApp(server, "/console/cost", (play, router) =>
      Effect.gen(function* () {
        yield* play.expect(userMenuTrigger(accounts.operator)).toExist();
        // No response reaches the app: neither the sign-out nor the session read it then makes.
        server.state.down.add("POST /api/auth/sign-out");
        server.state.down.add("GET /api/exports/session");
        yield* signOut(play, accounts.operator);
        yield* play.expect(HtmlLocator.role("alert")).toHaveText(/The sign-out failed\. You are still signed in\./);
        yield* play.expect(userMenuTrigger(accounts.operator)).toExist();
        yield* play.expect(tab("Cost")).toExist();
        expect(urlOf(router)).toBe("/console/cost");
        expect(server.state.signedIn).toEqual(accounts.operator);
        server.state.down.clear();
        yield* play.click(HtmlLocator.role("button", { name: "Try again" }));
        yield* play.expect(nameField).toExist();
        yield* play.expect(Locator.text("Your session ended. Sign in again to continue.")).toExist();
        expect(urlOf(router)).toBe("/sign-in");
        expect(server.state.signedIn).toBeUndefined();
      }),
    );
  });

  it.effect(
    "a session revoked while the stream is already Offline: the next poll asks for it and leads to sign-in, once",
    () => {
      // On the real server the update stream answered 501 and then 401: the dot settled on Offline and changed no
      // more, so the operator's screens stayed after a revoke (story 66 follow-up). The poll is what asks now.
      const server = makeServer({ signedIn: accounts.operator, down: new Set(["GET /api/exports/updates"]) });
      return runApp(server, "/console/energy", (play, router) =>
        Effect.gen(function* () {
          yield* TestClock.adjust("1 minute");
          yield* TestHost.settle;
          yield* play.expect(HtmlLocator.role("status", { name: "Live updates: Offline" })).toExist();
          server.state.signedIn = undefined;
          yield* TestClock.adjust("10 seconds");
          yield* TestHost.settle;
          yield* play.expect(nameField).toExist();
          yield* play.expect(Locator.text("Your session ended. Sign in again to continue.")).toExist();
          yield* play.expect(tab("Energy")).toBeAbsent();
          expect(urlOf(router)).toBe("/sign-in");
          // No loop: signed out, nothing polls and nothing asks for the session again.
          const before = server.state.requests.length;
          yield* TestClock.adjust("1 minute");
          yield* TestHost.settle;
          expect(server.state.requests.slice(before)).toEqual([]);
        }),
      );
    },
  );

  it.effect("a session revoked while the stream stays open: the next tab asks for it and leads to sign-in", () => {
    const server = makeServer({ signedIn: accounts.operator });
    return runApp(server, "/console/trace", (play, router) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role("status", { name: "Live updates: Live" })).toExist();
        server.state.signedIn = undefined;
        yield* router.push(AppRoute.ConsoleCost());
        yield* TestHost.settle;
        yield* play.expect(nameField).toExist();
        yield* play.expect(Locator.text("Your session ended. Sign in again to continue.")).toExist();
        yield* play.expect(tab("Cost")).toBeAbsent();
        expect(urlOf(router)).toBe("/sign-in");
      }),
    );
  });

  it.effect("a sign-out refused because the session is already gone leads to the sign-in screen", () => {
    const server = makeServer({ signedIn: accounts.finance });
    return runApp(server, "/finance/queue", (play, router) =>
      Effect.gen(function* () {
        yield* play.expect(userMenuTrigger(accounts.finance)).toExist();
        // The session ended on the server: sign-out and the session export both answer 401.
        server.state.signedIn = undefined;
        yield* signOut(play, accounts.finance);
        yield* play.expect(nameField).toExist();
        yield* play.expect(Locator.text("Your session ended. Sign in again to continue.")).toExist();
        yield* play.expect(Locator.text("You are still signed in.")).toBeAbsent();
        expect(urlOf(router)).toBe("/sign-in");
        expect(server.state.requests.slice(-2)).toEqual(["POST /api/auth/sign-out", "GET /api/exports/session"]);
      }),
    );
  });

  it.effect("the connection dot names the update stream's state", () => {
    const server = makeServer({ signedIn: accounts.employee });
    return runApp(server, "/chat", (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role("status", { name: "Live updates: Live" })).toExist();
      }),
    );
  });
});

// Story 64: on a phone the chat's composer sat under the empty thread, mid-window (owner's report, 440 x 956). The
// upload's `min-block-size: 100%` needs a definite height above it; kernel.css gives the page the window's height
// while its view holds the upload. happy-dom lays nothing out, so this checks both halves of that contract: the shell
// draws `.view-main > .upload` on /chat, and the stylesheet holds the rule that pins the composer.
describe("the employee chat's composer is pinned to the foot", () => {
  const css = readFileSync(resolve(import.meta.dirname, "../src/styles/kernel.css"), "utf8");

  it("kernel.css gives the page the window's height while its view holds the upload", () => {
    const rule = /#app > \.app:has\(\.view-main > \.upload\)\s*\{([^}]*)\}/.exec(css);
    expect(rule?.[1]).toContain("block-size: 100%");
  });

  it.effect("on /chat the upload is the view's own child, so the rule's selector matches", () =>
    runApp(makeServer({ signedIn: accounts.employee }), "/chat", (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role("button", { name: "Add a receipt" })).toExist();
        const upload = play.root.get(Locator.className("upload")) as TestHost.TestElement;
        const classesOf = (node: TestHost.TestElement | undefined) => (node?.attrs.class ?? "").split(" ");
        expect(classesOf(upload.parent)).toContain("view-main");
        const composer = upload.children.find(
          (child): child is TestHost.TestElement => child._tag === "Element" && classesOf(child).includes("composer"),
        );
        expect(composer?.tag).toBe("footer");
      }),
    ),
  );
});
