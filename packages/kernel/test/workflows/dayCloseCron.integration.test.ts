/**
 * The day close's catch-up (story 39, story 93; architecture 1.6.21): REQ-282, REQ-526, REQ-533, REQ-535, REQ-536.
 * Each tick runs through `cronTick` against a fresh database; the closes run for real on the in-memory engine. A tick
 * starts the next attempt of the lowest ended day without a `DayClosed` only (story 94), and each successful close then
 * starts the next one (REQ-535), so one tick heals a gap. Detached closes are awaited with a short live poll on their
 * `DayClosed` (a close's last record write), never on the TestClock.
 *
 * Working day 1 is Monday 7 December 2026, so Friday 11 December is day 5 and the Monday after it is day 6. Istanbul is
 * UTC+3, so 00:00 Istanbul is 21:00 UTC the evening before.
 */
import { describe, expect, it, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { operatorChanges } from "@kernel/db/schema/settings";
import { UserId } from "@kernel/domain/ids";
import { WorkingDay } from "@kernel/domain/vocabulary";
import { cronTick } from "@kernel/durable/defineCron";
import { WorkflowTestLive } from "@kernel/durable/testing";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Ladder } from "@kernel/kernel/ladder/Ladder";
import { packLayer } from "@kernel/kernel/pack";
import type { PackEvent } from "@kernel/kernel/record/projection";
import { Record } from "@kernel/kernel/record/Record";
import { Settings } from "@kernel/kernel/settings/Settings";
import type { SettingValues } from "@kernel/kernel/settings/SettingValues";
import { advanceWorkingDay } from "@kernel/kernel/settings/workingDay";
import { DAY_CLOSE_CRON, dayCloseTick } from "@kernel/kernel/workflows/day-close/cron";
import { dayClose } from "@kernel/kernel/workflows/day-close/dayClose";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { stubBundleVersion, stubModels, stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { DateTime, Effect, Layer } from "effect";
import {
  allDraws,
  closeDay,
  closedOf,
  closedOnce,
  closeEnv,
  closeOrder,
  closeStateOf,
  closeSucceeded,
  closeWatchLayer,
  drawsOf,
  eventCount,
  sampledWhole,
  watchedDayCloseLayer,
} from "./dayCloseSupport.js";

const ANCHOR = "2026-12-07";

/** 00:00 Istanbul on each date, as a tick's scheduled time (21:00 UTC the day before). */
const SATURDAY = new Date("2026-12-11T21:00:00Z");
const SUNDAY = new Date("2026-12-12T21:00:00Z");
const MONDAY = new Date("2026-12-13T21:00:00Z");
const TUESDAY = new Date("2026-12-14T21:00:00Z");
const minutesAfter = (at: Date, minutes: number) => new Date(at.getTime() + minutes * 60_000);

/** One sealed tick at `at`. The close it starts runs detached; a test awaits it with `closeEnded`. */
const tickAt = (at: Date) => cronTick("day-close", at.toISOString())(dayCloseTick(DateTime.fromDateUnsafe(at)));

/** The body of a tick at `at`, the catch-up: how many closes it started, 0 or 1. */
const startedAt = (at: Date) => dayCloseTick(DateTime.fromDateUnsafe(at));

/** Awaits the ends of the closes of `days` (attempt 1 each, unless given), in order; whether all succeeded. */
const allSucceeded = (closes: ReadonlyArray<number | readonly [number, number]>) =>
  Effect.gen(function* () {
    let ok = true;
    for (const close of closes) {
      const [day, attempt] = typeof close === "number" ? [close, 1] : close;
      if (!(yield* closeSucceeded(day, attempt))) ok = false;
    }
    return ok;
  });

/** Whether each of `days` holds exactly one `QueueDrawn`. */
const drawnOnce = (days: ReadonlyArray<number>) =>
  Effect.gen(function* () {
    for (const day of days) if ((yield* drawsOf(day)).length !== 1) return false;
    return true;
  });

/** The days of every recorded draw, in record order. */
const drawOrder = Effect.map(allDraws, (draws) => draws.map(({ drawn }) => drawn.workingDay));

/** Appends a `QueueDrawn` and then a `DayClosed` for `day`, as a close would, so the day counts as closed. */
const drawn = (day: number) =>
  Effect.gen(function* () {
    const record = yield* Record;
    yield* record.append({
      event: {
        _tag: "QueueDrawn",
        workingDay: WorkingDay.make(day),
        items: [],
        excess: 0,
        inputs: {
          queueCapacity: 90,
          mixedInPercent: 25,
          burnIn: { steps: [], thenPercent: 5 },
          goldenSet: [],
          kindsBeingEarned: [],
          earnedKinds: [],
          rates: [],
        },
        recordPosition: 0,
      } as PackEvent,
    });
    yield* record.append({ event: { _tag: "DayClosed", workingDay: WorkingDay.make(day), attempt: 1 } as PackEvent });
  });

describe("The day close's schedule", () => {
  it("REQ-536: ticks every five minutes, one named constant", () => {
    expect(DAY_CLOSE_CRON).toBe("*/5 * * * *");
  });
});

layer(freshDatabaseLayer("day_close_cron_live"), { timeout: 120_000 })("The day close's catch-up: live", (it) => {
  /** The live services on a Calendar fixed on `day`, whose closes' own catch-up reads that day. */
  const live = (day: number) => closeEnv({ day, mode: "live", values: sampledWhole() });

  it.effect("REQ-526/REQ-535: one tick closes every unclosed ended day, ascending; closed days and day 0 stay", () =>
    Effect.gen(function* () {
      yield* Effect.gen(function* () {
        yield* drawn(2);
        yield* drawn(4);
      }).pipe(Effect.provide(live(6)));

      yield* Effect.gen(function* () {
        // Saturday 00:00 ends Friday, day 5: days 1 to 5 have ended; 2 and 4 are closed.
        yield* tickAt(SATURDAY);
        expect(yield* allSucceeded([1, 3, 5])).toBe(true);
        expect(yield* closedOnce([1, 3, 5])).toBe(true);
        expect(yield* drawnOnce([1, 3, 5])).toBe(true);
        expect(yield* drawOrder).toEqual([2, 4, 1, 3, 5]);
        expect(yield* closeOrder).toEqual([2, 4, 1, 3, 5]);
        expect(yield* closedOf(0)).toEqual([]);
        expect(yield* drawsOf(0)).toEqual([]);
        // Later ticks, the weekend's included, find nothing to close.
        const before = yield* eventCount;
        for (const at of [SATURDAY, SUNDAY, MONDAY]) expect(yield* startedAt(at)).toBe(0);
        expect(yield* eventCount).toBe(before);
      }).pipe(Effect.provide(live(6)));
    }),
  );

  it.effect(
    "REQ-536: a tick with nothing to close appends nothing; the day ended at 00:00 closes at the next tick, once",
    () =>
      Effect.gen(function* () {
        const before = yield* eventCount;
        // Monday 23:55 Istanbul: day 6 has not ended, and every earlier day is closed.
        expect(yield* startedAt(minutesAfter(TUESDAY, -5))).toBe(0);
        expect(yield* eventCount).toBe(before);
        expect(yield* closeStateOf(6)).toBe("none");

        // Tuesday 00:00 Istanbul ends day 6: the tick closes it; the tick five minutes later does nothing.
        yield* tickAt(TUESDAY);
        expect(yield* closeSucceeded(6)).toBe(true);
        expect(yield* closedOnce([6])).toBe(true);
        expect(yield* drawnOnce([6])).toBe(true);
        const after = yield* eventCount;
        expect(yield* startedAt(minutesAfter(TUESDAY, 5))).toBe(0);
        expect(yield* eventCount).toBe(after);
        expect(yield* drawsOf(6)).toHaveLength(1);
      }).pipe(Effect.provide(live(7))),
  );

  it.effect("is sealed: a tick whose Calendar cannot read the mode still succeeds, and starts nothing", () => {
    const started: Array<number> = [];
    const stub = dayClose
      .layer(({ workingDay }) =>
        Effect.sync(() => {
          started.push(workingDay);
          return { items: 0, excess: 0 };
        }),
      )
      .pipe(Layer.provideMerge(WorkflowTestLive), Layer.provideMerge(Calendar.fixed(WorkingDay.make(6))));
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(tickAt(SATURDAY));
      expect(exit._tag).toBe("Success");
      expect(started).toEqual([]);
    }).pipe(Effect.provide(stub));
  });
});

layer(freshDatabaseLayer("day_close_cron_sim"), { timeout: 120_000 })("The day close's catch-up: simulation", (it) => {
  it.effect("REQ-526: days advanced past with no close started are drawn and closed after one tick, once each", () =>
    Effect.gen(function* () {
      const db = yield* Db;
      const now = new Date();
      for (const [setting, value] of [
        ["mode", "simulation"],
        ["anchorDate", ANCHOR],
      ] as const) {
        yield* db.insert(operatorChanges).values({
          id: Bun.randomUUIDv7(),
          setting,
          value,
          proposer: "bootstrap",
          why: "The database's bootstrap.",
          loosens: false,
          workingDay: 0,
          proposedAt: now,
          appliedAt: now,
        });
      }
      const services = Layer.mergeAll(
        Record.layer,
        Settings.fixed({ bundle: stubBundleVersion, policy: stubPolicyVersion, models: stubModels }),
        Ladder.empty,
      ).pipe(Layer.provideMerge(Layer.mergeAll(Calendar.layer, packLayer(stubPack))));
      const env = watchedDayCloseLayer.pipe(
        Layer.provideMerge(WorkflowTestLive),
        Layer.provideMerge(Layer.merge(services, closeWatchLayer)),
      );

      yield* Effect.gen(function* () {
        // The writer alone: the day moves 0 → 1 → 2 and no close is started, as when the Inbox's start failed.
        const operator = UserId.make(Bun.randomUUIDv7());
        expect(yield* advanceWorkingDay({ by: operator, why: "Next day." })).toBe(0);
        expect(yield* advanceWorkingDay({ by: operator, why: "And the next." })).toBe(1);
        expect(yield* drawOrder).toEqual([]);

        yield* tickAt(SATURDAY);
        expect(yield* allSucceeded([0, 1])).toBe(true);
        expect(yield* closedOnce([0, 1])).toBe(true);
        expect(yield* drawnOnce([0, 1])).toBe(true);
        expect(yield* drawOrder).toEqual([0, 1]);
        expect(yield* closeOrder).toEqual([0, 1]);

        const before = yield* eventCount;
        expect(yield* startedAt(TUESDAY)).toBe(0);
        expect(yield* eventCount).toBe(before);
        expect(yield* drawsOf(2)).toEqual([]);
        expect(yield* closedOf(2)).toEqual([]);
      }).pipe(Effect.provide(env));
    }),
  );
});

layer(freshDatabaseLayer("day_close_attempts"), { timeout: 120_000 })("The day close's attempts", (it) => {
  it.effect(
    "REQ-533: day 3 failed; one tick closes day 2, attempt 2 of day 3, then 4 and 5; attempt 1 stays failed",
    () =>
      Effect.gen(function* () {
        // Days 0 and 1 are closed; the closes' own catch-up stops there (the Calendar's day is 2).
        yield* closeDay(1).pipe(Effect.provide(closeEnv({ day: 2, values: sampledWhole() })));

        yield* Effect.gen(function* () {
          // Attempt 1 of day 3 fails inside the draw's lock: day 2 is not closed. It draws nothing.
          yield* dayClose.execute({ workingDay: WorkingDay.make(3), attempt: 1 }, { discard: true });
          expect(yield* closeSucceeded(3)).toBe(false);
          expect(yield* closeStateOf(3)).toBe("failed");
          expect(yield* drawsOf(3)).toEqual([]);

          yield* tickAt(SATURDAY);
          expect(yield* allSucceeded([2, [3, 2], 4, 5])).toBe(true);
          expect(yield* closedOnce([2, 3, 4, 5])).toBe(true);
          expect(yield* drawnOnce([2, 3, 4, 5])).toBe(true);
          expect(yield* drawOrder).toEqual([0, 1, 2, 3, 4, 5]);
          expect(yield* closeOrder).toEqual([0, 1, 2, 3, 4, 5]);
          // The failure stays recorded and visible; attempt 2 drew and closed the day.
          expect(yield* closeStateOf(5)).toBe("complete");
          expect(yield* closeStateOf(3, 1)).toBe("failed");
          expect(yield* closeStateOf(3, 2)).toBe("complete");
          expect(yield* closeStateOf(4, 1)).toBe("complete");
        }).pipe(Effect.provide(closeEnv({ day: 6, values: sampledWhole() })));
      }),
  );

  it.effect("REQ-533: a failed attempt is retried by the next tick; attempt 1 still polls as failed", () =>
    Effect.gen(function* () {
      // A mixed-in share out of range makes the draw fail, until it is put right.
      let values: SettingValues = sampledWhole({ mixedInPercent: 150 });
      yield* Effect.gen(function* () {
        yield* tickAt(SATURDAY);
        expect(yield* closeSucceeded(6)).toBe(false);
        expect(yield* closeStateOf(6)).toBe("failed");
        expect(yield* drawsOf(6)).toEqual([]);

        expect(yield* closedOf(6)).toEqual([]);

        values = sampledWhole();
        yield* tickAt(minutesAfter(SATURDAY, 5));
        expect(yield* closeSucceeded(6, 2)).toBe(true);
        expect(yield* closedOnce([6])).toBe(true);
        expect(yield* drawnOnce([6])).toBe(true);
        expect(yield* closeStateOf(6, 2)).toBe("complete");
        expect(yield* closeStateOf(6, 1)).toBe("failed");
      }).pipe(Effect.provide(closeEnv({ day: 7, liveValues: () => values })));
    }),
  );

  it.effect("a later attempt of a closed day returns the recorded draw and appends nothing", () =>
    Effect.gen(function* () {
      const [recorded] = yield* drawsOf(6);
      const closed = yield* closedOf(6);
      expect(closed).toHaveLength(1);
      const before = yield* eventCount;
      // A second engine build: attempt 2 of day 6 runs its step again against the record.
      const counts = yield* Effect.gen(function* () {
        return yield* dayClose.execute({ workingDay: WorkingDay.make(6), attempt: 2 });
      }).pipe(Effect.provide(closeEnv({ day: 7, values: sampledWhole({ queueCapacity: 1 }) })));
      expect(counts).toEqual({ items: recorded?.drawn.items.length, excess: recorded?.drawn.excess });
      expect(yield* drawsOf(6)).toEqual([recorded]);
      expect(yield* closedOf(6)).toEqual(closed);
      expect(yield* eventCount).toBe(before);
    }),
  );

  it.effect(
    "REQ-535: a gap of 15 unclosed days heals from one tick, ascending, one draw and one DayClosed per day",
    () =>
      Effect.gen(function* () {
        const gap = Array.from({ length: 15 }, (_, i) => 7 + i);
        yield* Effect.gen(function* () {
          expect(yield* drawsOf(7)).toEqual([]);
          expect(yield* closedOf(7)).toEqual([]);
          yield* tickAt(SATURDAY);
          // Only the tick starts a close: each later day's close is started by the one before's catch-up.
          expect(yield* allSucceeded(gap)).toBe(true);
          expect(yield* closedOnce(gap)).toBe(true);
          expect(yield* drawnOnce(gap)).toBe(true);
          expect((yield* drawOrder).slice(-15)).toEqual(gap);
          expect((yield* closeOrder).slice(-15)).toEqual(gap);
          // Each day's DayClosed comes after its own draw and before the next day's draw.
          const draws = yield* allDraws;
          for (const day of gap) {
            const [closed] = yield* closedOf(day);
            const own = draws.find(({ drawn }) => drawn.workingDay === day);
            const next = draws.find(({ drawn }) => drawn.workingDay === day + 1);
            expect(closed?.position).toBeGreaterThan(own?.position ?? Number.POSITIVE_INFINITY);
            if (next !== undefined) expect(closed?.position).toBeLessThan(next.position);
          }

          const before = yield* eventCount;
          expect(yield* startedAt(minutesAfter(SATURDAY, 5))).toBe(0);
          expect(yield* eventCount).toBe(before);
        }).pipe(Effect.provide(closeEnv({ day: 22, values: sampledWhole() })));
      }),
    30_000,
  );
});
