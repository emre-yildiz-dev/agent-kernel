/**
 * The invite page in the whole app (story 105, REQ-620, REQ-621): the real `App` under `Router.memory` over a scripted
 * server. The token arrives in the URL's fragment; it must travel only in the POST body, never in a request's path,
 * query or headers (a referrer included), never in the message log, the Model or the route, and the address bar must
 * hold no fragment afterwards.
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Option } from "effect";
import { Base64Url } from "effect/encoding";
import { TestClock } from "effect/testing";
import { Router } from "effect/ui";
import { BrowserRouter } from "effect/ui/html";
import { HtmlLocator } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { inviteUserOf } from "../src/page/invite.js";
import { AppRoute } from "../src/routes.js";
import { accounts, makeServer, runApp, urlOf } from "./support/appWorld.js";

const TOKEN = "eyJwIjoiaW52aXRlLXYxIn0.planted-invite-token-0001";
const alert = HtmlLocator.role("alert");

/** A planted fake whose payload part names `user`, so the signed-in page can tell whose link it is. */
const linkOf = (user: string, n: string): string =>
  `${Base64Url.encode(JSON.stringify({ p: "invite-v1", u: user }))}.planted-invite-token-${n}`;
const EMPLOYEE_LINK = linkOf(accounts.employee.name, "0002");
const OPERATOR_LINK = linkOf(accounts.operator.name, "0003");

/**
 * Every place the token must not be: request URLs and headers, the message log. `payloadPart`, when given, is the
 * token's unsigned half, scanned too.
 */
const leaksOf = (server: ReturnType<typeof makeServer>, log: unknown, payloadPart?: string): ReadonlyArray<string> => {
  const marks = payloadPart === undefined ? ["planted-invite"] : ["planted-invite", payloadPart];
  const places: Array<string> = [];
  for (const sent of server.state.sent) {
    if (sent.url.includes(TOKEN) || marks.some((mark) => sent.url.includes(mark))) places.push(`url ${sent.url}`);
    if (marks.some((mark) => JSON.stringify(sent.headers).includes(mark))) places.push(`headers of ${sent.url}`);
  }
  if (marks.some((mark) => JSON.stringify(log).includes(mark))) places.push("message log");
  return places;
};

const payloadOf = (token: string): string => token.split(".")[0] ?? "";
const signOutButton = HtmlLocator.role("button", { name: "Sign out and use this link" });

/** The root's message log and its Model as they stand. */
const logOf = (play: { readonly root: { readonly log: () => unknown; readonly model: () => unknown } }): unknown => [
  play.root.log(),
  play.root.model(),
];

describe("an invite link (REQ-620, REQ-621)", () => {
  it.effect("an anonymous visitor: the token is posted in the body only, the fragment cleared, then home", () => {
    const server = makeServer({ inviteTokens: { [TOKEN]: accounts.employee } });
    return runApp(server, `/invite#${TOKEN}`, (play, router) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.className("app")).toHaveAttribute("data-surface", "employee");
        expect(server.state.invites).toEqual([{ token: TOKEN }]);
        expect(server.state.requests).toContain("POST /api/auth/invite");
        // Home: the employee's first screen, with no fragment left.
        expect(urlOf(router)).toBe("/chat");
        expect(router.location().hash).toBe("");
        // Control: the log holds the invite's messages and the session, so the scan below reads what happened.
        expect(JSON.stringify(logOf(play))).toContain("SucceededInvite");
        expect(JSON.stringify(logOf(play))).toContain("ayse.demir");
        expect(leaksOf(server, logOf(play))).toEqual([]);
        // The route in the Model never carried the fragment.
        expect(JSON.stringify(router.location().route)).not.toContain("planted-invite");
      }),
    );
  });

  it.effect("an operator lands on the console", () => {
    const server = makeServer({ inviteTokens: { [TOKEN]: accounts.operator } });
    return runApp(server, `/invite#${TOKEN}`, (play, router) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.className("app")).toHaveAttribute("data-surface", "operator");
        expect(urlOf(router)).toBe("/console/trace");
      }),
    );
  });

  it.effect(
    "while the session is still loading, nothing redirects to sign-in and the fragment is kept to be read",
    () => {
      const server = makeServer({
        inviteTokens: { [TOKEN]: accounts.employee },
        slow: new Set(["GET /api/exports/session"]),
      });
      return runApp(server, `/invite#${TOKEN}`, (play, router) =>
        Effect.gen(function* () {
          yield* play.expect(HtmlLocator.role("status", { name: "Loading" })).toExist();
          expect(urlOf(router)).toBe("/invite");
          expect(router.location().hash).toBe(`#${TOKEN}`);
          expect(server.state.requests).toEqual(["GET /api/exports/session"]);

          yield* TestClock.adjust("1 second");
          yield* play.expect(Locator.className("app")).toHaveAttribute("data-surface", "employee");
          expect(server.state.invites).toEqual([{ token: TOKEN }]);
          expect(urlOf(router)).toBe("/chat");
          expect(router.location().hash).toBe("");
          expect(leaksOf(server, logOf(play))).toEqual([]);
        }),
      );
    },
  );

  it.effect(
    "a signed-in employee opens an operator link: whose session it is, then sign out, then the link is used",
    () => {
      const server = makeServer({ signedIn: accounts.employee, inviteTokens: { [OPERATOR_LINK]: accounts.operator } });
      const payload = payloadOf(OPERATOR_LINK);
      return runApp(server, `/invite#${OPERATOR_LINK}`, (play, router) =>
        Effect.gen(function* () {
          yield* play.expect(signOutButton).toExist();
          yield* play.expect(Locator.className("app")).toHaveAttribute("data-surface", "sign-in");
          yield* play.expect(Locator.text("Signed in as ayse.demir (employee).")).toExist();
          // Nothing posted, nobody signed out, no update stream: the session was asked, and that is all.
          expect(server.state.requests).toEqual(["GET /api/exports/session"]);
          expect(urlOf(router)).toBe("/invite");
          expect(router.location().hash).toBe(`#${OPERATOR_LINK}`);
          // Control: the log holds the check's answer, so the scan below reads what happened.
          expect(JSON.stringify(logOf(play))).toContain("OtherAccount");
          expect(leaksOf(server, logOf(play), payload)).toEqual([]);

          yield* play.click(signOutButton);
          yield* play.expect(Locator.className("app")).toHaveAttribute("data-surface", "operator");
          const signOut = server.state.requests.indexOf("POST /api/auth/sign-out");
          const invite = server.state.requests.indexOf("POST /api/auth/invite");
          expect(signOut).toBeGreaterThanOrEqual(0);
          expect(invite).toBeGreaterThan(signOut);
          expect(server.state.invites).toEqual([{ token: OPERATOR_LINK }]);
          expect(urlOf(router)).toBe("/console/trace");
          expect(router.location().hash).toBe("");
          expect(JSON.stringify(logOf(play))).toContain("SucceededInvite");
          expect(leaksOf(server, logOf(play), payload)).toEqual([]);
          // The route never carried the fragment, and the account just signed in never saw the signed-in invite page.
          expect(JSON.stringify(router.location().route)).not.toContain("planted-invite");
          expect(JSON.stringify(logOf(play)).match(/OtherAccount/g)?.length).toBe(1);
          const routesChanged = (
            play.root.log() as ReadonlyArray<{ message?: { _tag?: string; route?: { _tag?: string } } }>
          )
            .filter((entry) => entry.message?._tag === "ChangedRoute")
            .map((entry) => entry.message?.route?._tag);
          expect(routesChanged).toEqual(["ConsoleTrace"]);
        }),
      );
    },
  );

  it.effect("a double click on the button signs out once, then the link is used", () => {
    const server = makeServer({
      signedIn: accounts.employee,
      slow: new Set(["POST /api/auth/sign-out"]),
      inviteTokens: { [OPERATOR_LINK]: accounts.operator },
    });
    return runApp(server, `/invite#${OPERATOR_LINK}`, (play, router) =>
      Effect.gen(function* () {
        yield* play.click(signOutButton);
        // The sign-out is in flight: the button is disabled, so the second click does not reach it.
        yield* play.expect(signOutButton).toHaveAttribute("disabled", "");
        const second = yield* Effect.exit(play.click(signOutButton));
        expect(second._tag).toBe("Failure");

        yield* TestClock.adjust("1 second");
        yield* play.expect(Locator.className("app")).toHaveAttribute("data-surface", "operator");
        expect(server.state.requests.filter((r) => r === "POST /api/auth/sign-out")).toHaveLength(1);
        expect(server.state.requests.indexOf("POST /api/auth/invite")).toBeGreaterThan(
          server.state.requests.indexOf("POST /api/auth/sign-out"),
        );
        expect(server.state.signedIn).toEqual(accounts.operator);
        expect(urlOf(router)).toBe("/console/trace");
      }),
    );
  });

  it.effect("a signed-in operator opens their own link: nothing posted, no sign-out, home with no fragment", () => {
    const server = makeServer({ signedIn: accounts.operator, inviteTokens: { [OPERATOR_LINK]: accounts.operator } });
    return runApp(server, `/invite#${OPERATOR_LINK}`, (play, router) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.className("app")).toHaveAttribute("data-surface", "operator");
        expect(urlOf(router)).toBe("/console/trace");
        expect(router.location().hash).toBe("");
        expect(server.state.invites).toEqual([]);
        expect(server.state.requests).not.toContain("POST /api/auth/invite");
        expect(server.state.requests).not.toContain("POST /api/auth/sign-out");
        expect(JSON.stringify(logOf(play))).toContain("SameAccount");
        expect(leaksOf(server, logOf(play), payloadOf(OPERATOR_LINK))).toEqual([]);
      }),
    );
  });

  it.effect("the sign-out fails: the banner shows, nothing is posted, and a retry later uses the link", () => {
    const server = makeServer({
      signedIn: accounts.operator,
      signOutFails: true,
      inviteTokens: { [EMPLOYEE_LINK]: accounts.employee },
    });
    const payload = payloadOf(EMPLOYEE_LINK);
    return runApp(server, `/invite#${EMPLOYEE_LINK}`, (play, router) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text("Signed in as mert.kaya (operator).")).toExist();
        yield* play.click(signOutButton);
        yield* play.expect(alert).toHaveText("The sign-out failed. You are still signed in.");
        expect(server.state.signedIn).toEqual(accounts.operator);
        expect(server.state.requests).toContain("POST /api/auth/sign-out");
        expect(server.state.requests).not.toContain("POST /api/auth/invite");
        expect(urlOf(router)).toBe("/invite");
        expect(router.location().hash).toBe(`#${EMPLOYEE_LINK}`);
        yield* play.expect(signOutButton).toExist();
        expect(leaksOf(server, logOf(play), payload)).toEqual([]);

        server.state.signOutFails = false;
        yield* play.click(signOutButton);
        yield* play.expect(Locator.className("app")).toHaveAttribute("data-surface", "employee");
        expect(server.state.invites).toEqual([{ token: EMPLOYEE_LINK }]);
        expect(urlOf(router)).toBe("/chat");
        expect(router.location().hash).toBe("");
        expect(leaksOf(server, logOf(play), payload)).toEqual([]);
      }),
    );
  });

  it.effect("a refused token: one sentence and a link to sign in; the fragment is gone", () => {
    const server = makeServer();
    return runApp(server, `/invite#${TOKEN}`, (play, router) =>
      Effect.gen(function* () {
        yield* play.expect(alert).toHaveText("This link does not work.");
        yield* play.expect(HtmlLocator.role("link", { name: "Sign in" })).toHaveAttribute("href", "/sign-in");
        yield* play.expect(Locator.className("app")).toHaveAttribute("data-surface", "sign-in");
        expect(server.state.invites).toEqual([{ token: TOKEN }]);
        expect(urlOf(router)).toBe("/invite");
        expect(router.location().hash).toBe("");
        expect(leaksOf(server, logOf(play))).toEqual([]);
      }),
    );
  });

  it.effect("an empty fragment is refused without a request", () => {
    const server = makeServer();
    return runApp(server, "/invite", (play) =>
      Effect.gen(function* () {
        yield* play.expect(alert).toHaveText("This link does not work.");
        expect(server.state.requests).toEqual(["GET /api/exports/session"]);
      }),
    );
  });
});

describe("whose link it is (story 105 follow-up)", () => {
  /** A payload part as the CLI's codec writes it: unpadded base64url of the six claims' JSON (Node's `Buffer`). */
  const issuedPayload = (user: string, label: string): string =>
    Buffer.from(
      JSON.stringify({ p: "invite-v1", o: "https://example.test", u: user, l: label, iat: 1, exp: 2 }),
    ).toString("base64url");

  it("reads the user from a payload part the codec wrote, whatever its length, a non-ASCII label included", () => {
    const labels = ["A", "AB", "ABC", "Panel Çağrı", "Ö"];
    const residues = new Set<number>();
    for (const label of labels) {
      const payload = issuedPayload("mert.kaya", label);
      residues.add(Buffer.byteLength(Buffer.from(payload, "base64url")) % 3);
      expect(inviteUserOf(`#${payload}.planted-signature`)).toEqual(Option.some("mert.kaya"));
    }
    // Control: the labels cover every length mod 3, so unpadded input of each kind was decoded.
    expect([...residues].sort()).toEqual([0, 1, 2]);
  });

  it("anything else names nobody: empty, a bare #, garbage, JSON without `u`", () => {
    for (const fragment of ["", "#", "#%%%.x", "#not-json.x", `#${TOKEN}`]) {
      expect(inviteUserOf(fragment)).toEqual(Option.none());
    }
  });
});

describe("the browser's address bar (REQ-620)", () => {
  // The whole App cannot mount on TestHost over BrowserRouter (it needs a DOM container), so this checks the two
  // Router calls `AcceptInvite` makes, against happy-dom's real `window.location` and `history`.
  it.effect("over BrowserRouter: the location holds the fragment, and the replace AcceptInvite runs clears it", () =>
    Effect.gen(function* () {
      const router = yield* Router.Router;
      expect(router.location().hash).toBe(`#${TOKEN}`);
      expect(router.location().route._tag).toBe("Invite");
      yield* router.replace(AppRoute.Invite());
      expect(window.location.hash).toBe("");
      expect(window.location.pathname).toBe("/invite");
      expect(window.location.href).not.toContain("planted-invite");
      expect(router.location().hash).toBe("");
    }).pipe(
      Effect.provide(
        Layer.unwrap(
          Effect.sync(() => {
            window.history.replaceState(null, "", `/invite#${TOKEN}`);
            return BrowserRouter.layer({ routes: AppRoute });
          }),
        ),
      ),
    ),
  );
});
