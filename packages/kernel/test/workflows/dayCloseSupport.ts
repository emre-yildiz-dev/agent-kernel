/**
 * What the day close's and the finance queue's integration tests share (story 39): the kernel's services over the
 * file's fresh database with the stub pack, a Calendar fixed on the day the test names in simulation mode, `day-close@1` registered on a
 * FRESH in-memory engine (each provide is a new engine build), the Outbox, and seeders that put decided jobs into the
 * record as the walk would. The stub pack's acceptance (its counted error's issued outcome) is "no".
 */
import { assert } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { queue } from "@kernel/db/schema/projection";
import { events } from "@kernel/db/schema/record";
import { policyVersions } from "@kernel/db/schema/settings";
import type { QueueDrawn } from "@kernel/domain/events/queue";
import { type ImageId, JobId, UserId } from "@kernel/domain/ids";
import { type Kind, type Level, WorkingDay } from "@kernel/domain/vocabulary";
import { WorkflowTestLive } from "@kernel/durable/testing";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Outbox } from "@kernel/kernel/outbox/Outbox";
import { packLayer } from "@kernel/kernel/pack";
import type { PackEvent } from "@kernel/kernel/record/projection";
import { Record } from "@kernel/kernel/record/Record";
import { Settings } from "@kernel/kernel/settings/Settings";
import { defaultSettingValues, type SettingValues } from "@kernel/kernel/settings/SettingValues";
import { type DayCloseResult, dayClose, dayCloseBody } from "@kernel/kernel/workflows/day-close/dayClose";
import { unclosedDays } from "@kernel/kernel/workflows/day-close/days";
import { stubBundleVersion, stubModels, stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { and, asc, eq, sql } from "drizzle-orm";
import { Context, Deferred, Effect, Exit, Layer, Option } from "effect";
import { ladderEarning, pngBytes, receive, uuid7 } from "./support.js";

/** The end of each close's body on one engine build, by `<day>/<attempt>`. */
type CloseEnds = Map<string, Deferred.Deferred<Exit.Exit<DayCloseResult, unknown>>>;

/** The ends of the closes run on this engine build: built with it ({@link closeWatchLayer}), so never shared. */
export class CloseWatch extends Context.Service<CloseWatch, CloseEnds>()("test/day-close/CloseWatch") {}

/** A fresh watch per layer build. */
export const closeWatchLayer: Layer.Layer<CloseWatch> = Layer.effect(
  CloseWatch,
  Effect.sync((): CloseEnds => new Map()),
);

const endOf = (ends: CloseEnds, day: number, attempt: number) => {
  const key = `${day}/${attempt}`;
  const found = ends.get(key);
  if (found !== undefined) return found;
  const made = Deferred.makeUnsafe<Exit.Exit<DayCloseResult, unknown>>();
  ends.set(key, made);
  return made;
};

/** A day close's body that reports its end, success or failure, to the watch. */
export const watched =
  <E, R>(
    body: (payload: {
      readonly workingDay: WorkingDay;
      readonly attempt: number;
    }) => Effect.Effect<DayCloseResult, E, R>,
  ) =>
  (payload: { readonly workingDay: WorkingDay; readonly attempt: number }) =>
    Effect.gen(function* () {
      const ends = yield* CloseWatch;
      return yield* body(payload).pipe(
        Effect.onExit((exit) => Deferred.succeed(endOf(ends, payload.workingDay, payload.attempt), exit)),
      );
    });

/** THE day close's handler, watched: `dayCloseLayer` whose every close reports its end. Needs {@link CloseWatch}. */
export const watchedDayCloseLayer = dayClose.layer(watched(dayCloseBody));

/**
 * Awaits the end of the close of `day`'s `attempt` on this engine build, whoever started it (a tick, an advance, a
 * close's catch-up), and returns its exit. It never starts a close: one nobody starts is never awaited to an end, and
 * the test fails on its own timeout. No poll and no live wait.
 */
export const closeEnded = (day: number, attempt = 1) =>
  Effect.gen(function* () {
    return yield* Deferred.await(endOf(yield* CloseWatch, day, attempt));
  });

/** Whether the close of `day`'s `attempt` ended in success ({@link closeEnded}). */
export const closeSucceeded = (day: number, attempt = 1) => Effect.map(closeEnded(day, attempt), Exit.isSuccess);

/**
 * The services on a Calendar fixed on `day`, the day close on a fresh engine, and the Outbox. The ladder earns
 * `earned`; the settings are `values`.
 */
export const closeEnv = (a: {
  readonly day: number;
  readonly values?: SettingValues;
  readonly earned?: ReadonlyArray<Kind>;
  readonly mode?: "live" | "simulation";
  /** Read at each read of the settings instead of `values`, so a test can change them on one engine build. */
  readonly liveValues?: () => SettingValues;
}) => {
  const base = Layer.mergeAll(
    Calendar.fixed(WorkingDay.make(a.day), { mode: a.mode ?? "simulation", anchorDate: "2026-12-07" }),
    packLayer(stubPack),
  );
  const fixedSettings = Settings.fixed({
    bundle: stubBundleVersion,
    policy: stubPolicyVersion,
    models: stubModels,
    values: a.values ?? defaultSettingValues,
  });
  const liveValues = a.liveValues;
  const settings =
    liveValues === undefined
      ? fixedSettings
      : Layer.effect(
          Settings,
          Effect.gen(function* () {
            const fixed = yield* Settings;
            return Settings.of({ ...fixed, values: Effect.sync(liveValues) });
          }),
        ).pipe(Layer.provide(fixedSettings));
  const services = Layer.mergeAll(Record.layer, settings, ladderEarning(a.earned ?? [])).pipe(Layer.provideMerge(base));
  return Layer.mergeAll(watchedDayCloseLayer.pipe(Layer.provideMerge(WorkflowTestLive)), Outbox.layer).pipe(
    Layer.provideMerge(Layer.merge(services, closeWatchLayer)),
  );
};

/** Settings whose every earned kind is sampled whole, with no mix unless one is named. */
export const sampledWhole = (over: Partial<SettingValues> = {}): SettingValues => ({
  ...defaultSettingValues,
  burnIn: { steps: [], thenPercent: 100 },
  mixedInPercent: 0,
  ...over,
});

/**
 * Stores the stub policy version in `settings.policy_versions`, where the finance queue looks a job's version up
 * (story 43): `Settings.fixed` serves it, but no table holds it otherwise. Once per database; a second insert does
 * nothing.
 */
export const storeStubPolicyVersion = Effect.gen(function* () {
  const db = yield* Db;
  yield* db
    .insert(policyVersions)
    .values({
      id: stubPolicyVersion.policyVersionId,
      content: stubPolicyVersion.policy,
      sentBy: "bootstrap",
      workingDay: 1,
    })
    .onConflictDoNothing();
});

/**
 * Receives a job with an image of its own, as the Inbox would, under the stub policy version, which it stores first.
 * Returns the job id and the image id.
 */
export const receiveJob = (label: string) =>
  Effect.gen(function* () {
    yield* storeStubPolicyVersion;
    const jobId = JobId.make(uuid7());
    const bytes = pngBytes(`day-close-${label}:${uuid7()}`);
    const imageId = yield* receive({
      jobId,
      bytes,
      item: (id: ImageId) => ({ title: "A book", imageId: id }),
      policyVersionId: stubPolicyVersion.policyVersionId,
    });
    return { jobId, imageId, bytes };
  });

/** The text every seeded decision gives as its reason: the export must never carry it. */
export const SEEDED_REASON = "seeded-reason-of-the-decision";

/** The `DecisionIssued` of a job: by a run at `level`, or by a rule when no level is named. */
export const decisionOf = (jobId: JobId, a: { readonly outcome: "yes" | "no"; readonly level?: Level }) =>
  ({
    _tag: "DecisionIssued",
    jobId,
    outcome: a.outcome,
    reason: SEEDED_REASON,
    provisional: true,
    by:
      a.level === undefined ? { _tag: "Rule", rule: "stub" } : { _tag: "Run", runId: uuid7() as never, level: a.level },
  }) as PackEvent;

/** A received job with its kind, if any, and no decision yet. */
export const kindedJob = (a: { readonly label: string; readonly kind?: Kind }) =>
  Effect.gen(function* () {
    const received = yield* receiveJob(a.label);
    const record = yield* Record;
    if (a.kind !== undefined) {
      yield* record.append({
        event: { _tag: "KindDerived", jobId: received.jobId, kind: a.kind, basis: { category: "special" } },
      });
    }
    return received;
  });

/**
 * A received job decided on the Calendar's day: its kind, if any, then `DecisionIssued` by a run at `level`, or by a
 * rule when no level is named.
 */
export const decidedJob = (a: { readonly outcome: "yes" | "no"; readonly level?: Level; readonly kind?: Kind }) =>
  Effect.gen(function* () {
    const received = yield* kindedJob({
      label: `${a.outcome}-${a.level ?? "rule"}`,
      ...(a.kind === undefined ? {} : { kind: a.kind }),
    });
    const record = yield* Record;
    yield* record.append({ event: decisionOf(received.jobId, a) });
    return received;
  });

/** `count` decided jobs alike. */
export const decidedJobs = (
  count: number,
  a: { readonly outcome: "yes" | "no"; readonly level?: Level; readonly kind?: Kind },
) =>
  Effect.forEach(
    Array.from({ length: count }, () => a),
    decidedJob,
  );

/** A finance verdict on a job. */
export const judge = (jobId: JobId, verdict: "yes" | "no" = "yes") =>
  Effect.gen(function* () {
    const record = yield* Record;
    yield* record.append({
      event: { _tag: "VerdictReceived", jobId, judge: UserId.make(uuid7()), verdict, form: { note: "" } } as PackEvent,
    });
  });

/** Runs `day-close@1` for the day to its end and returns its counts; fails the test if the execution failed. */
export const closeOnly = (day: number) =>
  Effect.gen(function* () {
    const workingDay = WorkingDay.make(day);
    const exit = yield* Effect.exit(dayClose.execute({ workingDay, attempt: 1 }));
    if (Exit.isFailure(exit)) return assert.fail(`the close of day ${day} failed`);
    return { counts: exit.value, executionId: yield* dayClose.executionId({ workingDay, attempt: 1 }) };
  });

/**
 * Closes, in order, every earlier day of the simulation (from day 0) that has no `DayClosed` yet, as the cron's
 * catch-up would (REQ-526, REQ-533: days close in order), then the day itself with {@link closeOnly}.
 */
export const closeDay = (day: number) =>
  Effect.gen(function* () {
    for (const earlier of yield* unclosedDays(0, day - 1)) yield* closeOnly(earlier);
    return yield* closeOnly(day);
  });

/** Every stored `QueueDrawn`, in record order, with its own position. */
export const allDraws = Effect.gen(function* () {
  const db = yield* Db;
  const rows = yield* db
    .select({ payload: events.payload, position: events.position })
    .from(events)
    .where(eq(events.type, "QueueDrawn"))
    .orderBy(asc(events.position));
  return rows.map((row) => ({ drawn: row.payload as QueueDrawn, position: row.position }));
});

/**
 * Every stored `DayClosed` whose payload names the day (story 94), in record order: its position, its key and the day
 * it was stamped.
 */
export const closedOf = (day: number) =>
  Effect.gen(function* () {
    const db = yield* Db;
    return yield* db
      .select({
        position: events.position,
        executionId: events.executionId,
        stepName: events.stepName,
        stamped: events.workingDay,
        attempt: sql<number>`(${events.payload}->>'attempt')::int`,
      })
      .from(events)
      .where(and(eq(events.type, "DayClosed"), sql`(${events.payload}->>'workingDay')::int = ${day}`))
      .orderBy(asc(events.position));
  });

/** Whether each of `days` holds exactly one `DayClosed`: the close's last record write before its catch-up. */
export const closedOnce = (days: ReadonlyArray<number>) =>
  Effect.gen(function* () {
    for (const day of days) if ((yield* closedOf(day)).length !== 1) return false;
    return true;
  });

/** The days of every recorded `DayClosed`, in record order. */
export const closeOrder = Effect.gen(function* () {
  const db = yield* Db;
  const rows = yield* db
    .select({ day: sql<number>`(${events.payload}->>'workingDay')::int` })
    .from(events)
    .where(eq(events.type, "DayClosed"))
    .orderBy(asc(events.position));
  return rows.map((row) => Number(row.day));
});

/** The record position of a job's `DecisionIssued`. */
export const decisionPosition = (jobId: JobId) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const rows = yield* db
      .select({ position: events.position })
      .from(events)
      .where(and(eq(events.type, "DecisionIssued"), eq(events.jobId, jobId)));
    return rows[0]?.position ?? -1;
  });

/** Every stored `QueueDrawn` whose payload names the day, with the day it was stamped. */
export const drawsOf = (day: number) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const rows = yield* db
      .select({ payload: events.payload, stamped: events.workingDay, stepName: events.stepName })
      .from(events)
      .where(and(eq(events.type, "QueueDrawn"), sql`(${events.payload}->>'workingDay')::int = ${day}`))
      .orderBy(asc(events.position));
    return rows.map((row) => ({ drawn: row.payload as QueueDrawn, stamped: row.stamped, stepName: row.stepName }));
  });

/** The day's rows of the queue projection, by position. */
export const queueRowsOf = (day: number) =>
  Effect.gen(function* () {
    const db = yield* Db;
    return yield* db.select().from(queue).where(eq(queue.workingDay, day)).orderBy(asc(queue.position));
  });

/** A signed promotion of the stub bundle version for `kinds`. */
export const signPromotion = (kinds: ReadonlyArray<Kind>) =>
  Effect.gen(function* () {
    const record = yield* Record;
    yield* record.append({
      event: {
        _tag: "PromotionSigned",
        promotionId: uuid7(),
        bundleVersionId: stubBundleVersion.bundleVersionId,
        kinds,
        reviewId: uuid7(),
        signer: UserId.make(uuid7()),
      } as PackEvent,
    });
  });

/** How many events the record holds. */
export const eventCount = Effect.gen(function* () {
  const db = yield* Db;
  const [row] = yield* db.select({ n: sql<number>`count(*)::int` }).from(events);
  return Number(row?.n ?? 0);
});

/** The polled result of an attempt of the day's close on the current engine: "none", "running", "complete" or "failed". */
export const closeStateOf = (day: number, attempt = 1) =>
  Effect.gen(function* () {
    const executionId = yield* dayClose.executionId({ workingDay: WorkingDay.make(day), attempt });
    const polled = yield* dayClose.poll(executionId);
    if (Option.isNone(polled)) return "none" as const;
    if (polled.value._tag !== "Complete") return "running" as const;
    return Exit.isSuccess(polled.value.exit) ? ("complete" as const) : ("failed" as const);
  });
