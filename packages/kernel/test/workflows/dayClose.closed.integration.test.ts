/**
 * A day is closed only when its alarm has run (story 94, REQ-540, REQ-541, REQ-542, INV-5, INV-15; architecture
 * 1.6.23). `day-close@1` appends a keyed `DayClosed` after its draw and its alarm, and every "ended day not yet closed"
 * check reads it: a close whose alarm failed is retried by the next catch-up, and day D+1 draws only after D's
 * `DayClosed`, so it never earns a kind D's alarm demoted. One database, one timeline, over the real `Ladder.layer`;
 * its `earnedKinds` can be made to die once, as the real layer dies when the record is unavailable. The stub pack's
 * acceptance is "no"; a counted error is a "no" judged "yes".
 */
import { expect, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { events } from "@kernel/db/schema/record";
import { Kind, WorkingDay } from "@kernel/domain/vocabulary";
import { defineStep } from "@kernel/durable";
import { WorkflowTestLive } from "@kernel/durable/testing";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Ladder } from "@kernel/kernel/ladder/Ladder";
import { packLayer } from "@kernel/kernel/pack";
import { RecordUnavailable } from "@kernel/kernel/record/errors";
import { Record } from "@kernel/kernel/record/Record";
import { Settings } from "@kernel/kernel/settings/Settings";
import { dayCloseTick } from "@kernel/kernel/workflows/day-close/cron";
import {
  closeDayStep,
  closeTheDay,
  DayCloseResult,
  dayClose,
  dayCloseBody,
  drawQueueStep,
  drawTheQueue,
} from "@kernel/kernel/workflows/day-close/dayClose";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { stubBundleVersion, stubModels, stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { and, asc, eq, sql } from "drizzle-orm";
import { DateTime, Effect, Exit, Layer } from "effect";
import { signPromotion } from "../settings/ladderEvents.js";
import {
  allDraws,
  closeDay,
  closedOf,
  closedOnce,
  closeStateOf,
  closeSucceeded,
  closeWatchLayer,
  decidedJobs,
  drawsOf,
  eventCount,
  judge,
  sampledWhole,
  watched,
  watchedDayCloseLayer,
} from "./dayCloseSupport.js";

const kind = Kind.make("special/closed-alarm");

/**
 * What the next calls of `Ladder.earnedKinds` do, in order: "pass" reads the real ladder, "die" dies as the real layer
 * does on an unavailable record. Once empty, every call passes.
 */
let ladderCalls: Array<"pass" | "die"> = [];

/** `Ladder.layer`, whose `earnedKinds` follows {@link ladderCalls}. */
const flakyLadder = Layer.effect(
  Ladder,
  Effect.gen(function* () {
    const real = yield* Ladder;
    return Ladder.of({
      earned: real.earned,
      earnedKinds: Effect.suspend(() =>
        ladderCalls.shift() === "die" ? Effect.die(new RecordUnavailable()) : real.earnedKinds,
      ),
    });
  }),
).pipe(Layer.provide(Ladder.layer));

/** Whether the close runs as before story 94: its draw only, no alarm, no `DayClosed`, no catch-up. */
let legacy = false;

/** The day close's handler, run as before story 94 while {@link legacy} holds. */
const legacyOrReal = dayClose.layer(
  watched((payload) =>
    legacy
      ? defineStep({ name: drawQueueStep, success: DayCloseResult, execute: drawTheQueue(payload.workingDay) })
      : dayCloseBody(payload),
  ),
);

/** The services with the flaky real ladder on a Calendar fixed on `day`, and the day close on a FRESH engine. */
const closedEnv = (day: number, handler = watchedDayCloseLayer) => {
  const base = Layer.mergeAll(
    Calendar.fixed(WorkingDay.make(day), { mode: "simulation", anchorDate: "2026-12-07" }),
    packLayer(stubPack),
  );
  const services = Layer.mergeAll(
    Record.layer,
    Settings.fixed({
      bundle: stubBundleVersion,
      policy: stubPolicyVersion,
      models: stubModels,
      values: sampledWhole(),
    }),
    flakyLadder,
  ).pipe(Layer.provideMerge(base));
  return handler.pipe(Layer.provideMerge(WorkflowTestLive), Layer.provideMerge(Layer.merge(services, closeWatchLayer)));
};

/**
 * One cron tick's body, the catch-up (in simulation the current day is the Calendar's): how many closes it started,
 * 0 or 1. The started close runs detached; a test awaits its end with `closeEnded`, which never starts one.
 */
const tick = (minute: number) => dayCloseTick(DateTime.fromDateUnsafe(new Date(Date.UTC(2026, 11, 20, 21, minute))));

/** Runs the close of `day`'s `attempt` that this test starts itself, to its end, and returns its exit. */
const awaitClose = (day: number, attempt: number) =>
  Effect.exit(dayClose.execute({ workingDay: WorkingDay.make(day), attempt }));

/** Every stored `KindDemoted` of `kind`, with its key and its position. */
const demotions = Effect.gen(function* () {
  const db = yield* Db;
  return yield* db
    .select({ position: events.position, executionId: events.executionId, stepName: events.stepName })
    .from(events)
    .where(and(eq(events.type, "KindDemoted"), sql`${events.payload}->>'kind' = ${kind}`))
    .orderBy(asc(events.position));
});

/** The record position of the day's `QueueDrawn`. */
const drawPosition = (day: number) =>
  Effect.map(allDraws, (draws) => draws.find(({ drawn }) => drawn.workingDay === day)?.position);

layer(freshDatabaseLayer("day_close_closed"), { timeout: 120_000 })(
  "A day is closed only when its alarm has run (story 94)",
  (it) => {
    it.effect(
      "REQ-540/REQ-541/REQ-542: a failed alarm leaves its day unclosed; the next tick retries it, then closes D+1 without the demoted kind",
      () =>
        Effect.gen(function* () {
          const day = 10;
          const next = day + 1;
          // Day D: the kind is earned, and its alarm fires on 60 judged solo acceptances with 3 counted errors.
          yield* Effect.gen(function* () {
            yield* signPromotion(stubBundleVersion.bundleVersionId, [kind]);
            const decided = yield* decidedJobs(60, { outcome: "no", level: "student", kind });
            yield* Effect.forEach(decided, (job, i) => judge(job.jobId, i < 3 ? "yes" : "no"));
          }).pipe(Effect.provide(closedEnv(day)));
          // Day D+1: solo acceptances of the kind, which an earned kind would draw whole in the solo stratum.
          yield* decidedJobs(4, { outcome: "no", level: "student", kind }).pipe(Effect.provide(closedEnv(next)));
          // Every day before D is closed, on a Calendar fixed on D, so no close's own catch-up reaches D.
          yield* closeDay(day - 1).pipe(Effect.provide(closedEnv(day)));
          expect(yield* closedOnce(Array.from({ length: day }, (_, i) => i))).toBe(true);

          yield* Effect.gen(function* () {
            // REQ-540: attempt 1 of D draws (the draw's ladder read passes), then its alarm's ladder read dies.
            ladderCalls = ["pass", "die"];
            expect(Exit.isFailure(yield* awaitClose(day, 1))).toBe(true);
            expect(yield* closeStateOf(day)).toBe("failed");
            expect(ladderCalls).toEqual([]);
            const [drawn] = yield* drawsOf(day);
            const drawnAt = yield* drawPosition(day);
            expect(yield* drawsOf(day)).toHaveLength(1);
            expect(drawn?.drawn.inputs.earnedKinds).toEqual([kind]);
            expect(drawn?.drawn.items.filter((item) => item.stratum === "solo")).toHaveLength(60);
            expect(yield* demotions).toEqual([]);
            expect(yield* closedOf(day)).toEqual([]);

            // REQ-542: D is drawn but not closed, so D+1's close fails inside its lock and appends nothing.
            const before = yield* eventCount;
            const refused = yield* Effect.flip(drawTheQueue(WorkingDay.make(next)));
            expect(refused._tag).toBe("EarlierDayNotClosed");
            expect(Exit.isFailure(yield* awaitClose(next, 1))).toBe(true);
            expect(yield* closeStateOf(next)).toBe("failed");
            expect(yield* drawsOf(next)).toEqual([]);
            expect(yield* eventCount).toBe(before);

            // REQ-541: one tick starts attempt 2 of D: the recorded draw, the alarm again, the DayClosed; its own
            // catch-up then closes D+1 (its attempt 2).
            // The tick starts exactly one close, attempt 2 of D; D's own catch-up step starts attempt 2 of D+1. Both are
            // awaited by their end, never started by the test.
            expect(yield* tick(0)).toBe(1);
            expect(yield* closeSucceeded(day, 2)).toBe(true);
            expect(yield* closeSucceeded(next, 2)).toBe(true);
            expect(yield* closedOnce([day, next])).toBe(true);
            expect(yield* closeStateOf(day, 1)).toBe("failed");
            expect(yield* closeStateOf(day, 2)).toBe("complete");
            expect(yield* closeStateOf(next, 1)).toBe("failed");
            expect(yield* closeStateOf(next, 2)).toBe("complete");
            // The retry returned the recorded draw: the same event at the same record position, nothing re-appended.
            expect(yield* drawsOf(day)).toEqual([drawn]);
            expect(yield* drawPosition(day)).toBe(drawnAt);

            const demoted = yield* demotions;
            expect(demoted.map(({ position, ...key }) => key)).toEqual([
              { executionId: `day-close@1/${day}`, stepName: `evaluate-alarm/${kind}` },
            ]);
            const [closed] = yield* closedOf(day);
            expect(yield* closedOf(day)).toHaveLength(1);
            expect(closed).toMatchObject({
              executionId: `day-close@1/${day}`,
              stepName: closeDayStep,
              stamped: next + 1,
              // REQ-550: the DayClosed records the attempt that completed the close: attempt 2.
              attempt: 2,
            });
            // The DayClosed comes after D's draw and its demotion, and before D+1's draw.
            expect(closed?.position).toBeGreaterThan((yield* drawPosition(day)) ?? Number.POSITIVE_INFINITY);
            expect(closed?.position).toBeGreaterThan(demoted[0]?.position ?? Number.POSITIVE_INFINITY);
            expect(closed?.position).toBeLessThan((yield* drawPosition(next)) ?? -1);

            // D+1's draw read the ladder after the demotion: the kind is not earned, so nothing of it is solo.
            const [nextDrawn] = yield* drawsOf(next);
            expect(nextDrawn?.drawn.inputs.earnedKinds).not.toContain(kind);
            expect(nextDrawn?.drawn.items.filter((item) => item.stratum === "solo")).toEqual([]);

            // A further tick starts nothing and appends nothing: one draw, one demotion, one DayClosed per day.
            const after = yield* eventCount;
            expect(yield* tick(5)).toBe(0);
            expect(yield* eventCount).toBe(after);
            expect(yield* closeStateOf(day, 3)).toBe("none");
            expect(yield* drawsOf(day)).toHaveLength(1);
            expect(yield* demotions).toHaveLength(1);
            expect(yield* closedOf(day)).toHaveLength(1);
            expect(yield* closedOf(next)).toHaveLength(1);
          }).pipe(Effect.ensuring(Effect.sync(() => (ladderCalls = []))), Effect.provide(closedEnv(next + 1)));
        }),
      60_000,
    );

    it.effect("INV-5: a rerun of a closed day, a later attempt on a second engine build, appends nothing", () =>
      Effect.gen(function* () {
        const day = 10;
        const before = yield* eventCount;
        const [drawn] = yield* drawsOf(day);
        yield* Effect.gen(function* () {
          // Attempt 3 is new to this engine build: every step body runs again against the record.
          const counts = yield* dayClose.execute({ workingDay: WorkingDay.make(day), attempt: 3 });
          expect(counts).toEqual({ items: drawn?.drawn.items.length, excess: drawn?.drawn.excess });
          // The step on its own, run again, returns the same.
          expect(yield* closeTheDay(WorkingDay.make(day), 3)).toBe(1);
          // The record keeps the attempt that closed the day, not a later rerun's.
          expect((yield* closedOf(day)).map((row) => row.attempt)).toEqual([2]);
        }).pipe(Effect.provide(closedEnv(day + 2)));
        // Attempt 1 again, on a third build.
        yield* Effect.exit(dayClose.execute({ workingDay: WorkingDay.make(day), attempt: 1 })).pipe(
          Effect.provide(closedEnv(day + 2)),
        );
        expect(yield* eventCount).toBe(before);
        expect(yield* closedOf(day)).toHaveLength(1);
        expect(yield* demotions).toHaveLength(1);
      }),
    );

    it.effect(
      "a day whose attempt succeeded without a DayClosed (a close from before story 94) is closed by its next attempt",
      () =>
        Effect.gen(function* () {
          const day = 12;
          yield* Effect.gen(function* () {
            legacy = true;
            yield* dayClose.execute({ workingDay: WorkingDay.make(day), attempt: 1 });
            legacy = false;
            expect(yield* closeStateOf(day, 1)).toBe("complete");
            expect(yield* drawsOf(day)).toHaveLength(1);
            expect(yield* closedOf(day)).toEqual([]);
            const drawnAt = yield* drawPosition(day);

            // The tick passes the complete attempt 1 and starts attempt 2: the recorded draw, then the DayClosed.
            expect(yield* tick(10)).toBe(1);
            expect(yield* closeSucceeded(day, 2)).toBe(true);
            expect(yield* closedOnce([day])).toBe(true);
            expect(yield* closeStateOf(day, 2)).toBe("complete");
            expect(yield* drawsOf(day)).toHaveLength(1);
            expect((yield* closedOf(day)).map((row) => row.attempt)).toEqual([2]);
            expect(yield* drawPosition(day)).toBe(drawnAt);
          }).pipe(
            Effect.ensuring(Effect.sync(() => (legacy = false))),
            Effect.provide(closedEnv(day + 1, legacyOrReal)),
          );
        }),
      60_000,
    );
  },
);
