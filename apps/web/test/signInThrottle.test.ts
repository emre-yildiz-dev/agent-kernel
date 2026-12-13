/**
 * The sign-in Command against a throttled server (story 97, REQ-582): the 429's `Retry-After`, in seconds or as an
 * HTTP date, becomes the minutes the page names; a 429 without the declared error and any other answer stay a collapsed
 * failure; a 401 stays a refusal. A lost request is offline: the page's "server not reached" play test.
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { Failure } from "../src/api/failure.js";
import { pausedCopy } from "../src/page/signIn.js";
import { minutesUntil, Session, SessionMessage, SignIn, SignInPaused, sessionAfter } from "../src/session.js";
import { type Answer, fakeServer, json } from "./support/fakeServer.js";

const signIn = (answer: Answer) =>
  SignIn.make({ name: "ayse", password: Redacted.make("secret") }).effect.pipe(
    Effect.provide(SignIn.layer.pipe(Layer.provide(fakeServer(answer).layer))),
  );

const throttled = (retryAfter?: string): Response => {
  const response = json(429, { _tag: "SignInThrottled" });
  if (retryAfter !== undefined) response.headers.set("retry-after", retryAfter);
  return response;
};

const paused = (minutes: number | null) => SessionMessage.FailedSignIn({ reason: SignInPaused.make({ minutes }) });

describe("a throttled sign-in (REQ-582)", () => {
  it.effect("a 429 with Retry-After in seconds is Paused for the minutes, rounded up", () =>
    Effect.gen(function* () {
      expect(yield* signIn(() => throttled("600"))).toEqual(paused(10));
      expect(yield* signIn(() => throttled("601"))).toEqual(paused(11));
      expect(yield* signIn(() => throttled("30"))).toEqual(paused(1));
    }),
  );

  it.effect("a 429 with Retry-After as an HTTP date counts from the clock", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-13T10:00:00Z"));
      expect(yield* signIn(() => throttled("Sun, 13 Dec 2026 10:15:00 GMT"))).toEqual(paused(15));
      // A date already past: due now, so about a minute. No header or an unreadable one: no time to name.
      expect(yield* signIn(() => throttled("Sun, 13 Dec 2026 09:00:00 GMT"))).toEqual(paused(1));
      expect(yield* signIn(() => throttled())).toEqual(paused(null));
      expect(yield* signIn(() => throttled("soon"))).toEqual(paused(null));
    }),
  );

  it.effect("a 401, with the refusal or bare, is still refused; anything else stays a collapsed failure", () =>
    Effect.gen(function* () {
      const refused = SessionMessage.FailedSignIn({ reason: "refused" });
      expect(yield* signIn(() => json(401, { _tag: "SignInRefused" }))).toEqual(refused);
      expect(yield* signIn(() => new Response(null, { status: 401 }))).toEqual(refused);
      expect(yield* signIn(() => Promise.reject(new TypeError("network down")))).toEqual(
        SessionMessage.FailedSignIn({ reason: Failure.Unexpected() }),
      );
      const unexpected = SessionMessage.FailedSignIn({ reason: Failure.Unexpected() });
      expect(yield* signIn(() => json(500, {}))).toEqual(unexpected);
      // A 429 that is not the API's `SignInThrottled`, from a proxy say, is not a pause.
      expect(yield* signIn(() => json(429, { error: "slow down" }))).toEqual(unexpected);
    }),
  );

  it("a paused sign-in leaves nobody signed in", () => {
    expect(sessionAfter(Session.Loading(), paused(10))).toEqual(Session.Anonymous());
  });

  it("minutesUntil and the sentence", () => {
    expect(minutesUntil("0", 0)).toBe(1);
    expect(minutesUntil("", 0)).toBeNull();
    expect(minutesUntil(" 120 ", 0)).toBe(2);
    expect(pausedCopy(1)).toBe("Sign-ins are paused after too many failed tries; try again in about 1 minute.");
    expect(pausedCopy(null)).toBe("Sign-ins are paused after too many failed tries; try again later.");
  });
});
