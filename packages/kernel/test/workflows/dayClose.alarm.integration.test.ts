/**
 * The day close's alarm (story 51, REQ-201, REQ-480, INV-5, INV-11): `day-close@1`'s step `evaluate-alarm` demotes an
 * earned kind whose alarm fires as of the closed day, once, with no review, over the real `Ladder.layer`. One database,
 * one ascending timeline: each scenario closes later days than the one before. The stub pack's acceptance is "no"; a
 * counted error is a "no" judged "yes".
 */
import { expect, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { memoryReviews } from "@kernel/db/schema/memory";
import { events } from "@kernel/db/schema/record";
import { Kind, WorkingDay } from "@kernel/domain/vocabulary";
import { WorkflowTestLive } from "@kernel/durable/testing";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Ladder } from "@kernel/kernel/ladder/Ladder";
import { packLayer } from "@kernel/kernel/pack";
import { Record } from "@kernel/kernel/record/Record";
import { alarm } from "@kernel/kernel/rules/alarm";
import type { RecordedEvent } from "@kernel/kernel/rules/judgedPool";
import { chooseLevel } from "@kernel/kernel/rules/routing";
import { Settings } from "@kernel/kernel/settings/Settings";
import { alarmEventTypes, evaluateAlarm } from "@kernel/kernel/workflows/day-close/alarm";
import { dayClose, dayCloseLayer } from "@kernel/kernel/workflows/day-close/dayClose";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { stubBundleVersion, stubModels, stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { Effect, Exit, Layer } from "effect";
import { signPromotion } from "../settings/ladderEvents.js";
import { closeDay, closeOnly, decidedJobs, judge, sampledWhole } from "./dayCloseSupport.js";

const failing = Kind.make("special/alarm-fires");
const quiet = Kind.make("special/alarm-quiet");
const regranted = Kind.make("special/alarm-regranted");

/** The services with the real `Ladder.layer` on a Calendar fixed on `day`, and the day close on a FRESH engine. */
const alarmEnv = (day: number) => {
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
    Ladder.layer,
  ).pipe(Layer.provideMerge(base));
  return dayCloseLayer.pipe(Layer.provideMerge(WorkflowTestLive), Layer.provideMerge(services));
};

/** `judged` student acceptances of `kind` decided on the Calendar's day, `wrong` of them judged "yes". */
const soloAcceptances = (kind: Kind, judged: number, wrong: number) =>
  Effect.gen(function* () {
    const decided = yield* decidedJobs(judged, { outcome: "no", level: "student", kind });
    yield* Effect.forEach(decided, (job, i) => judge(job.jobId, i < wrong ? "yes" : "no"));
  });

/** Every stored `KindDemoted` of `kind`, with its key and its stamp. */
const demotionsOf = (kind: Kind) =>
  Effect.gen(function* () {
    const db = yield* Db;
    return yield* db
      .select({
        payload: events.payload,
        executionId: events.executionId,
        stepName: events.stepName,
        stamped: events.workingDay,
      })
      .from(events)
      .where(and(eq(events.type, "KindDemoted"), sql`${events.payload}->>'kind' = ${kind}`))
      .orderBy(asc(events.position));
  });

const reviewCount = Effect.gen(function* () {
  const db = yield* Db;
  const [row] = yield* db.select({ n: sql<number>`count(*)::int` }).from(memoryReviews);
  return Number(row?.n ?? 0);
});

/** The events the alarm reads, as the step loads them. */
const alarmRecord = Effect.gen(function* () {
  const db = yield* Db;
  const rows = yield* db
    .select({ workingDay: events.workingDay, payload: events.payload })
    .from(events)
    .where(inArray(events.type, [...alarmEventTypes]))
    .orderBy(asc(events.position));
  return rows.map(
    (row): RecordedEvent => ({ workingDay: row.workingDay, event: row.payload as { readonly _tag: string } }),
  );
});

/** Attempt 2 of the day's close, on its own engine build; fails the test if it failed. */
const closeAgain = (day: number) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(dayClose.execute({ workingDay: WorkingDay.make(day), attempt: 2 }));
    expect(Exit.isSuccess(exit)).toBe(true);
  });

layer(freshDatabaseLayer("day_close_alarm"), { timeout: 120_000 })("The day close's alarm (story 51)", (it) => {
  it.effect(
    "a firing kind is demoted once, with no review; a quiet kind stays earned; reruns and later closes add nothing",
    () =>
      Effect.gen(function* () {
        const day = 10;
        yield* Effect.gen(function* () {
          yield* signPromotion(stubBundleVersion.bundleVersionId, [failing, quiet, regranted]);
          yield* soloAcceptances(failing, 60, 3);
          yield* soloAcceptances(quiet, 60, 2);
        }).pipe(Effect.provide(alarmEnv(day)));

        // REQ-201: the close of day 10 demotes the firing kind, and only it.
        yield* closeDay(day).pipe(Effect.provide(alarmEnv(day + 1)));
        const demoted = yield* demotionsOf(failing);
        expect(demoted).toHaveLength(1);
        expect(demoted[0]?.payload).toEqual({
          _tag: "KindDemoted",
          kind: failing,
          bundleVersionId: stubBundleVersion.bundleVersionId,
          windowDays: 5,
          countedErrors: 3,
          judged: 60,
        });
        expect(demoted[0]?.executionId).toBe(`day-close@1/${day}`);
        expect(demoted[0]?.stepName).toBe(`evaluate-alarm/${failing}`);
        expect(demoted[0]?.stamped).toBe(day + 1);
        expect(yield* demotionsOf(quiet)).toEqual([]);

        // The ladder holds the kind not earned, its next job goes to the teacher, and no review row exists (INV-11).
        const earned = yield* Effect.gen(function* () {
          const ladder = yield* Ladder;
          return { failing: yield* ladder.earned(failing), quiet: yield* ladder.earned(quiet) };
        }).pipe(Effect.provide(alarmEnv(day + 1)));
        expect(earned).toEqual({ failing: false, quiet: true });
        expect(chooseLevel({ kind: failing, earned: earned.failing, triggers: [] }).level).toBe("teacher");
        expect(yield* reviewCount).toBe(0);

        // INV-5: attempt 2 on a second engine build, and the step run again, append nothing and count the same.
        const before = yield* evaluateAlarm(WorkingDay.make(day)).pipe(Effect.provide(alarmEnv(day + 1)));
        expect(before).toEqual({ demoted: 1 });
        yield* closeAgain(day).pipe(Effect.provide(alarmEnv(day + 1)));
        expect(yield* demotionsOf(failing)).toHaveLength(1);
        expect(yield* evaluateAlarm(WorkingDay.make(day)).pipe(Effect.provide(alarmEnv(day + 1)))).toEqual(before);

        // REQ-480: the next close still sees the old decisions in its windows; the kind is not earned, so no demotion.
        yield* closeOnly(day + 1).pipe(Effect.provide(alarmEnv(day + 2)));
        expect(alarm(stubPack, yield* alarmRecord, { kind: failing, asOf: day + 1 }).fired).toBeDefined();
        expect(yield* demotionsOf(failing)).toHaveLength(1);

        // A later clean window: by day 30 even the 20-day window no longer holds day 10, so the alarm is quiet; the
        // kind stays demoted.
        const clean = 30;
        yield* Effect.gen(function* () {
          yield* soloAcceptances(quiet, 12, 0);
        }).pipe(Effect.provide(alarmEnv(day + 2)));
        yield* closeDay(clean).pipe(Effect.provide(alarmEnv(clean + 1)));
        expect(alarm(stubPack, yield* alarmRecord, { kind: failing, asOf: clean }).fired).toBeUndefined();
        expect(yield* demotionsOf(failing)).toHaveLength(1);
        expect(yield* demotionsOf(quiet)).toEqual([]);
        const stillDemoted = yield* Effect.gen(function* () {
          return yield* (yield* Ladder).earned(failing);
        }).pipe(Effect.provide(alarmEnv(clean + 1)));
        expect(stillDemoted).toBe(false);
        expect(yield* reviewCount).toBe(0);
      }),
    90_000,
  );

  it.effect(
    "a backlog close after a newer grant re-earned the kind does not demote it",
    () =>
      Effect.gen(function* () {
        const day = 40;
        yield* Effect.gen(function* () {
          yield* soloAcceptances(regranted, 60, 3);
        }).pipe(Effect.provide(alarmEnv(day)));
        // A newer signed promotion re-earns the kind before day 20 is closed.
        yield* signPromotion(stubBundleVersion.bundleVersionId, [quiet, regranted]).pipe(
          Effect.provide(alarmEnv(day + 1)),
        );

        // As of day 20 the alarm fires on the old grant's decisions; the step skips the stale grant.
        expect(alarm(stubPack, yield* alarmRecord, { kind: regranted, asOf: day }).fired).toBeDefined();
        yield* closeDay(day).pipe(Effect.provide(alarmEnv(day + 1)));
        expect(yield* demotionsOf(regranted)).toEqual([]);
        const earned = yield* Effect.gen(function* () {
          return yield* (yield* Ladder).earned(regranted);
        }).pipe(Effect.provide(alarmEnv(day + 1)));
        expect(earned).toBe(true);
      }),
    60_000,
  );
});
