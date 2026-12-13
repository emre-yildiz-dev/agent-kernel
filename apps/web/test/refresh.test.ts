import { describe, expect, it } from "@effect/vitest";
import type { UpdateNotice } from "@kernel/domain/messages/out/exports/updates";
import { Duration, Effect, Fiber, Queue, Stream } from "effect";
import { TestClock } from "effect/testing";
import { POLL_INTERVAL, type RefreshSignal, refreshSignals, retryDelay } from "../src/refresh.js";
import { notice } from "./fixtures.js";

/** Lets forked fibers run after a clock move or an offer. */
const settle = Effect.gen(function* () {
  for (let i = 0; i < 50; i++) yield* Effect.yieldNow;
});

/** Runs the signals of `open` in the background and returns what they emitted so far, on demand. */
const watch = <E1, E2>(open: Effect.Effect<Stream.Stream<unknown, E2>, E1>) =>
  Effect.gen(function* () {
    const out: Array<RefreshSignal> = [];
    const fiber = yield* refreshSignals(open).pipe(
      Stream.runForEach((signal) => Effect.sync(() => out.push(signal))),
      Effect.forkChild,
    );
    yield* settle;
    const refetches = (reason?: string) =>
      out.filter((s) => s._tag === "RequestedRefetch" && (reason === undefined || s.reason === reason)).length;
    const states = () => out.flatMap((s) => (s._tag === "ChangedConnection" ? [s.connection] : []));
    return { out, refetches, states, stop: Fiber.interrupt(fiber) };
  });

const advance = (duration: Duration.Input) => TestClock.adjust(duration).pipe(Effect.andThen(settle));

describe("refreshSignals (REQ-238, REQ-239)", () => {
  it.effect("the first open is Live and refetches nothing: the screen's query loads on its own", () =>
    Effect.gen(function* () {
      const w = yield* watch(Effect.succeed(Stream.never));
      expect(w.states()).toEqual(["Connecting", "Live"]);
      expect(w.refetches()).toBe(0);
      yield* advance("1 minute");
      expect(w.refetches()).toBe(0);
      yield* w.stop;
    }),
  );

  it.effect("one notice: the watched export is fetched exactly once more", () =>
    Effect.gen(function* () {
      const notices = yield* Queue.unbounded<UpdateNotice>();
      const w = yield* watch(Effect.succeed(Stream.fromQueue(notices)));
      expect(w.refetches()).toBe(0);
      yield* Queue.offer(notices, notice);
      yield* settle;
      expect(w.refetches()).toBe(1);
      expect(w.refetches("notice")).toBe(1);
      yield* Queue.offer(notices, notice);
      yield* settle;
      expect(w.refetches()).toBe(2);
      yield* w.stop;
    }),
  );

  it.effect("the stream fails, a new one opens: one refetch on reconnect, Reconnecting then Live", () =>
    Effect.gen(function* () {
      let opens = 0;
      const open = Effect.sync(() => {
        opens += 1;
        return opens === 1 ? Stream.fail("dropped") : Stream.never;
      });
      const w = yield* watch(open);
      expect(w.states()).toEqual(["Connecting", "Live", "Reconnecting"]);
      expect(w.refetches()).toBe(0);
      yield* advance(retryDelay(1));
      expect(opens).toBe(2);
      expect(w.states()).toEqual(["Connecting", "Live", "Reconnecting", "Live"]);
      expect(w.refetches("reconnect")).toBe(1);
      expect(w.refetches()).toBe(1);
      yield* advance("1 minute");
      expect(w.refetches()).toBe(1);
      yield* w.stop;
    }),
  );

  it.effect("a stream that ends is a drop like a failure", () =>
    Effect.gen(function* () {
      let opens = 0;
      const w = yield* watch(Effect.sync(() => (++opens === 1 ? Stream.empty : Stream.never)));
      yield* advance(retryDelay(1));
      expect(w.refetches("reconnect")).toBe(1);
      yield* w.stop;
    }),
  );

  it.effect("the stream fails on open and keeps failing: one refetch per poll interval, while it is retried", () =>
    Effect.gen(function* () {
      let opens = 0;
      const w = yield* watch(
        Effect.suspend(() => {
          opens += 1;
          return Effect.fail("refused");
        }),
      );
      expect(w.states()).toEqual(["Connecting", "Reconnecting"]);
      expect(w.refetches()).toBe(0);
      yield* advance(Duration.subtract(POLL_INTERVAL, Duration.millis(1)));
      expect(w.refetches()).toBe(0);
      yield* advance(Duration.millis(1));
      expect(w.refetches("poll")).toBe(1);
      yield* advance(POLL_INTERVAL);
      expect(w.refetches("poll")).toBe(2);
      yield* advance(POLL_INTERVAL);
      expect(w.refetches()).toBe(3);
      expect(w.refetches("poll")).toBe(3);
      // Retried all along: 0 s, 1 s, 3 s, 7 s, then every 10 s.
      expect(opens).toBeGreaterThanOrEqual(5);
      expect(w.states()).toEqual(["Connecting", "Reconnecting", "Offline"]);
      yield* w.stop;
    }),
  );

  it.effect("polling stops once the stream is back, after the one reconnect refetch", () =>
    Effect.gen(function* () {
      let up = false;
      const w = yield* watch(Effect.suspend(() => (up ? Effect.succeed(Stream.never) : Effect.fail("refused"))));
      yield* advance(Duration.times(POLL_INTERVAL, 2));
      expect(w.refetches("poll")).toBe(2);
      up = true;
      yield* advance(POLL_INTERVAL);
      const afterReconnect = w.refetches();
      expect(w.refetches("reconnect")).toBe(1);
      expect(w.states().at(-1)).toBe("Live");
      yield* advance("5 minutes");
      expect(w.refetches()).toBe(afterReconnect);
      yield* w.stop;
    }),
  );

  it("waits 1 s, then twice as long per failure, never longer than the poll interval", () => {
    expect([1, 2, 3, 4, 5, 9].map((n) => Duration.toMillis(retryDelay(n)))).toEqual([
      1000, 2000, 4000, 8000, 10000, 10000,
    ]);
  });

  it.effect("a stream that opens and drops at once is not reopened every second, and goes Offline", () =>
    Effect.gen(function* () {
      let opens = 0;
      const w = yield* watch(
        Effect.sync(() => {
          opens += 1;
          return Stream.empty;
        }),
      );
      yield* advance("1 minute");
      // Waits of 1, 2, 4, 8, then 10 s: about ten opens in a minute, not sixty.
      expect(opens).toBeLessThanOrEqual(10);
      expect(w.refetches("reconnect")).toBe(opens - 1);
      expect(w.states().at(-1)).toBe("Offline");
      yield* w.stop;
    }),
  );

  it.effect("a stream that carried a notice was healthy: after it drops, the next wait is 1 s again", () =>
    Effect.gen(function* () {
      let opens = 0;
      const w = yield* watch(
        Effect.sync(() => {
          opens += 1;
          return opens <= 3 ? Stream.empty : opens === 4 ? Stream.make(notice) : Stream.never;
        }),
      );
      // Opens at 0, 1, 3 drop at once; the open at 7 s carries a notice and drops.
      yield* advance("7 seconds");
      expect(opens).toBe(4);
      expect(w.refetches("notice")).toBe(1);
      yield* advance(retryDelay(1));
      expect(opens).toBe(5);
      expect(w.states().at(-1)).toBe("Live");
      yield* w.stop;
    }),
  );

  it.effect("an open that dies is a failed attempt: the export is still polled and the stream reopened", () =>
    Effect.gen(function* () {
      let opens = 0;
      const w = yield* watch(
        Effect.suspend(() => {
          opens += 1;
          return opens <= 4 ? Effect.die("boom") : Effect.succeed(Stream.never);
        }),
      );
      expect(w.states()).toEqual(["Connecting", "Reconnecting"]);
      // Opens at 0, 1, 3 and 7 s die; the one at 15 s holds.
      yield* advance(POLL_INTERVAL);
      expect(w.refetches("poll")).toBe(1);
      expect(opens).toBe(4);
      expect(w.states().at(-1)).toBe("Offline");
      yield* advance("5 seconds");
      expect(opens).toBe(5);
      expect(w.states().at(-1)).toBe("Live");
      expect(w.refetches("reconnect")).toBe(1);
      yield* w.stop;
    }),
  );

  it.effect("a stream that dies while read is a drop, not the end of the signals", () =>
    Effect.gen(function* () {
      let opens = 0;
      const w = yield* watch(Effect.sync(() => (++opens === 1 ? Stream.die("boom") : Stream.never)));
      yield* advance(retryDelay(1));
      expect(opens).toBe(2);
      expect(w.refetches("reconnect")).toBe(1);
      expect(w.states().at(-1)).toBe("Live");
      yield* w.stop;
    }),
  );

  it.effect("a first open that never completes: the export is polled each interval", () =>
    Effect.gen(function* () {
      const w = yield* watch(Effect.never);
      expect(w.states()).toEqual(["Connecting"]);
      yield* advance(POLL_INTERVAL);
      expect(w.refetches("poll")).toBe(1);
      yield* advance(POLL_INTERVAL);
      expect(w.refetches("poll")).toBe(2);
      yield* advance(POLL_INTERVAL);
      expect(w.refetches()).toBe(3);
      yield* w.stop;
    }),
  );
});
