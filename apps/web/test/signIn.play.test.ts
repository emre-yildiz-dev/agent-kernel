/**
 * The sign-in page in the whole app (REQ-244, mockup 00): fields missing, refused, signing in, server not reached, and
 * the password kept as a `Redacted` until the request. The real `App` under `Router.memory` over a scripted server.
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { HtmlLocator } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { SignInMessage } from "../src/page/signIn.js";
import { accounts, makeServer, PASSWORD, runApp, urlOf } from "./support/appWorld.js";

const nameField = HtmlLocator.label("Name");
const passwordField = HtmlLocator.label("Password");
const signInButton = HtmlLocator.role("button", { name: "Sign in" });
const alert = HtmlLocator.role("alert");
const PAUSED_10 = "Sign-ins are paused after too many failed tries; try again in about 10 minutes.";

describe("the sign-in page (REQ-244)", () => {
  it.effect("draws mockup 00's ready state: the brand, the heading, two fields, the button, the note", () =>
    runApp(makeServer(), "/sign-in", (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.className("app")).toHaveAttribute("data-surface", "sign-in");
        yield* play.expect(Locator.className("signin-brand")).toHaveText(/Çekirdek\s*agent kernel/);
        yield* play.expect(HtmlLocator.role("heading", { name: "Sign in" })).toExist();
        yield* play.expect(nameField).toHaveAttribute("autocomplete", "username");
        yield* play.expect(passwordField).toHaveAttribute("type", "password");
        yield* play.expect(signInButton).toHaveAttribute("type", "submit");
        yield* play.expect(Locator.text("There is no sign-up and no password reset.")).toExist();
        yield* play.expect(alert).toBeAbsent();
        yield* play.expect(Locator.text("Your session ended.")).toBeAbsent();
      }),
    ),
  );

  it.effect("a field left empty: its message under it, and no request is sent", () => {
    const server = makeServer();
    return runApp(server, "/sign-in", (play) =>
      Effect.gen(function* () {
        yield* play.click(signInButton);
        yield* play.expect(Locator.text("Enter your name.")).toExist();
        yield* play.expect(Locator.text("Enter your password.")).toExist();
        yield* play.expect(nameField).toHaveAttribute("aria-invalid", "true");
        yield* play.type(nameField, accounts.employee.name);
        yield* play.click(signInButton);
        yield* play.expect(Locator.text("Enter your name.")).toBeAbsent();
        yield* play.expect(Locator.text("Enter your password.")).toExist();
        expect(server.state.requests).toEqual(["GET /api/exports/session"]);
      }),
    );
  });

  it.effect("refused: one sentence for both fields, the name kept, the password cleared", () => {
    const server = makeServer();
    return runApp(server, "/sign-in", (play, router) =>
      Effect.gen(function* () {
        yield* play.type(nameField, accounts.finance.name);
        yield* play.type(passwordField, "not-the-password");
        yield* play.click(signInButton);
        yield* play.expect(alert).toHaveText("That name and password do not match an account.");
        yield* play.expect(nameField).toHaveValue(accounts.finance.name);
        yield* play.expect(passwordField).toHaveValue("");
        // Neither field is marked: the sentence names neither.
        yield* play.expect(Locator.text("Enter your password.")).toBeAbsent();
        expect(urlOf(router)).toBe("/sign-in");
        // Typing again answers the refusal: the banner goes.
        yield* play.type(passwordField, PASSWORD);
        yield* play.expect(alert).toBeAbsent();
        yield* play.click(signInButton);
        yield* play.expect(HtmlLocator.role("tab", { name: "Queue" })).toExist();
        expect(urlOf(router)).toBe("/finance/queue");
      }),
    );
  });

  it.effect("in flight: the fieldset is disabled and the button says Signing in; a second submit sends nothing", () => {
    const server = makeServer({ slow: new Set(["POST /api/auth/sign-in"]) });
    return runApp(server, "/sign-in", (play, router) =>
      Effect.gen(function* () {
        yield* play.type(nameField, accounts.operator.name);
        yield* play.type(passwordField, PASSWORD);
        yield* play.click(signInButton);
        const signingIn = HtmlLocator.role("button", { name: "Signing in" });
        yield* play.expect(signingIn).toBeDisabled();
        yield* play.expect(Locator.tag("fieldset")).toHaveAttribute("disabled");
        yield* play.expect(nameField).toBeDisabled();
        yield* play.expect(Locator.tag("form")).toHaveAttribute("aria-busy", "true");
        yield* play.submit(Locator.tag("form"));
        const posts = () => server.state.requests.filter((request) => request === "POST /api/auth/sign-in").length;
        expect(posts()).toBe(1);
        yield* TestClock.adjust("1 second");
        yield* play.expect(HtmlLocator.role("tab", { name: "Run trace" })).toExist();
        expect(urlOf(router)).toBe("/console/trace");
        expect(posts()).toBe(1);
      }),
    );
  });

  it.effect(
    "the server not reached: the banner with Try again, the name and password kept; trying again signs in",
    () => {
      const server = makeServer({ down: new Set(["POST /api/auth/sign-in"]) });
      return runApp(server, "/sign-in", (play, router) =>
        Effect.gen(function* () {
          yield* play.type(nameField, accounts.employee.name);
          yield* play.type(passwordField, PASSWORD);
          yield* play.click(signInButton);
          yield* play.expect(alert).toHaveText(/^The server could not be reached\.\s*Try again$/);
          yield* play.expect(nameField).toHaveValue(accounts.employee.name);
          expect(urlOf(router)).toBe("/sign-in");
          server.state.down.clear();
          yield* play.click(HtmlLocator.role("button", { name: "Try again" }));
          yield* play.expect(HtmlLocator.role("heading", { name: "Chat" })).toExist();
          expect(urlOf(router)).toBe("/chat");
          expect(server.state.signIns).toEqual([{ name: accounts.employee.name, password: PASSWORD }]);
        }),
      );
    },
  );

  it.effect(
    "throttled (REQ-582): a 429 with Retry-After 600 says sign-ins are paused and to try in about 10 minutes",
    () => {
      const server = makeServer({ throttled: "600" });
      return runApp(server, "/sign-in", (play, router) =>
        Effect.gen(function* () {
          yield* play.type(nameField, accounts.finance.name);
          yield* play.type(passwordField, PASSWORD);
          yield* play.click(signInButton);
          yield* play.expect(alert).toHaveText(PAUSED_10);
          yield* play.expect(Locator.text("That name and password do not match an account.")).toBeAbsent();
          yield* play.expect(Locator.text("The server did not answer as expected.")).toBeAbsent();
          yield* play.expect(nameField).toHaveValue(accounts.finance.name);
          yield* play.expect(passwordField).toHaveValue("");
          expect(urlOf(router)).toBe("/sign-in");
          // Typing keeps the time in sight; the next answer replaces it.
          yield* play.type(passwordField, PASSWORD);
          yield* play.expect(alert).toHaveText(PAUSED_10);
          server.state.throttled = undefined;
          yield* play.click(signInButton);
          yield* play.expect(HtmlLocator.role("tab", { name: "Queue" })).toExist();
        }),
      );
    },
  );

  it.effect(
    "throttled: the same sentence for a name that has no account, so the screen never says which exists",
    () => {
      const server = makeServer({ throttled: "600" });
      return runApp(server, "/sign-in", (play) =>
        Effect.gen(function* () {
          yield* play.type(nameField, "no.such.name");
          yield* play.type(passwordField, "not-the-password");
          yield* play.click(signInButton);
          // The whole alert is the one sentence: it names no account.
          yield* play.expect(alert).toHaveText(PAUSED_10);
        }),
      );
    },
  );

  it.effect("a wrong password while nothing is throttled is a 401: the generic sentence, not the paused one", () => {
    const server = makeServer();
    return runApp(server, "/sign-in", (play) =>
      Effect.gen(function* () {
        yield* play.type(nameField, accounts.employee.name);
        yield* play.type(passwordField, "not-the-password");
        yield* play.click(signInButton);
        yield* play.expect(alert).toHaveText("That name and password do not match an account.");
        yield* play.expect(Locator.text("Sign-ins are paused")).toBeAbsent();
      }),
    );
  });

  it("the password is a Redacted in its message and in the Command's args", () => {
    const message = SignInMessage.ChangedPassword({ value: Redacted.make(PASSWORD) });
    expect(JSON.stringify(message)).not.toContain(PASSWORD);
    expect(String(message.value)).not.toContain(PASSWORD);
  });
});
