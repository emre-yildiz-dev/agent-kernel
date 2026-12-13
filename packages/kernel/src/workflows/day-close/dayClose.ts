/**
 * The day close (story 39, story 93, REQ-162, REQ-535, REQ-163, REQ-281, REQ-453; AD-4, AD-5, AD-14, AD-15, INV-4, INV-5, INV-26): the
 * workflow `day-close@1` draws finance's queue for one working day, once.
 *
 * Payload: the working day that closed and the attempt (story 93, REQ-533, architecture 1.6.20). Idempotency key:
 * {@link closeKey}, `<day>/<attempt>`, so one attempt is one execution however often it is started, and a failed
 * attempt stays stored and visible while the next one runs. It is pack-free: the body reads the pack through the
 * `Pack` service. Who starts which attempt is `start.ts`'s: the cron's catch-up
 * (the lowest ended day without a `DayClosed`) and the simulation's advance (only in order, REQ-534).
 *
 * Its first step, `draw-queue`, first looks in the record for a `QueueDrawn` of the day and, if one exists, returns that
 * event's counts and appends nothing (REQ-163, REQ-541): a rerun, or a later attempt, returns the recorded draw.
 * Otherwise, under a short lock on the record's events, it fails `EarlierDayNotClosed` if an earlier ended day has no
 * `DayClosed` (days close in order, REQ-542), considers every decision appended after the previous draw's
 * `recordPosition` whose day is at most its own (REQ-527, REQ-528), reads the settings, the earned kinds of the ladder
 * and, per earned kind, its sampling rate (`samplingRate` over the verdicts of jobs of that kind after the latest
 * `PromotionSigned` naming it), draws the day's own decisions and the late decisions of earlier days under those days'
 * recorded inputs, and appends `QueueDrawn` with every input it read and the position it read up to (REQ-525, AD-5
 * rule 2), so a rerun never reads them again. The append is keyed per DAY (`day-close@1/<day>`, `draw-queue`), not per
 * attempt, so the record holds one draw per day whatever the attempt. It returns counts only: the items drawn and the
 * excess over the capacity, both from the stored event.
 *
 * After the draw, its step `evaluate-alarm` (story 51, REQ-201, REQ-480; `alarm.ts`) runs the alarm as of the closed day
 * for every earned kind and appends `KindDemoted`, with no review, for each kind whose alarm fires, keyed per day and
 * kind, so a rerun or a later attempt appends nothing. Its lock serialises it against any concurrent close's alarm
 * step and draw.
 *
 * After the alarm, its step `close-day` (story 94, REQ-540; architecture 1.6.23) appends `DayClosed` for the day, keyed
 * per DAY (`day-close@1/<day>`, `close-day`), so a rerun or a later attempt appends nothing. Only now does the day count
 * as closed: a close whose alarm step failed leaves its day drawn but not closed, so the next catch-up starts its next
 * attempt, whose draw returns the recorded `QueueDrawn` and whose alarm runs again (REQ-541). Days close in order: the
 * draw of day D+1 runs only after D's `DayClosed`, so it never reads the earned kinds before D's alarm has demoted one
 * (REQ-542). The workflow's result stays the draw's counts.
 *
 * After the `DayClosed`, its step `catch-up` runs the catch-up (REQ-535): it starts the next attempt of the lowest
 * ended day still without a `DayClosed`, detached, and returns 0 or 1. So a gap of unclosed days heals one close after
 * another. It runs after `close-day`, or it would pick its own running day again. A failure of that step fails the
 * close loudly; the day is closed already.
 *
 * `dayClose` is the DEFINITION (the Inbox starts it); `dayCloseLayer` is the HANDLER, which only the worker builds.
 */
import { Db } from "@kernel/db/Db";
import { jobs, queue } from "@kernel/db/schema/projection";
import { events } from "@kernel/db/schema/record";
import { CloseAttempt, type DayClosed } from "@kernel/domain/events/dayClose";
import type { DrawInputs, QueueDrawn } from "@kernel/domain/events/queue";
import { JobId } from "@kernel/domain/ids";
import { NonNegativeInt } from "@kernel/domain/numbers";
import { Kind, Level, WorkingDay } from "@kernel/domain/vocabulary";
import { defineStep, defineWorkflow } from "@kernel/durable";
import { and, asc, eq, gt, gte, isNotNull, lte, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { Calendar } from "../../calendar/Calendar.js";
import { Ladder } from "../../ladder/Ladder.js";
import { Pack } from "../../pack.js";
import type { PackEvent } from "../../record/projection.js";
import { drawnOf } from "../../record/queue.js";
import { Record } from "../../record/Record.js";
import {
  type DayJob,
  drawQueue,
  type QueueDrawInput,
  type QueueDrawPack,
  type QueueItem,
} from "../../rules/drawQueue.js";
import { samplingRate } from "../../rules/samplingRate.js";
import { Settings } from "../../settings/Settings.js";
import { AlarmResult, alarmStep, evaluateAlarm } from "./alarm.js";
import { EarlierDayNotClosed, firstWorkingDay, unclosedEarlierDays } from "./days.js";
import { startNextClose } from "./start.js";

/** The day close's draw step. Frozen with the workflow's name. */
export const drawQueueStep = "draw-queue";

/** The day close's closing step, after the alarm and before the catch-up (REQ-540). Frozen with the workflow's name. */
export const closeDayStep = "close-day";

/** The day close's catch-up step, after the day is closed (REQ-535). Frozen with the workflow's name. */
export const catchUpStep = "catch-up";

/** What the step and the workflow return: counts only (INV-5). */
export const DayCloseResult = Schema.Struct({ items: NonNegativeInt, excess: NonNegativeInt });
export type DayCloseResult = typeof DayCloseResult.Type;

/** An attempt's number: 1 for the first close of a day, one more for each retry of a failed one. */
export const Attempt = CloseAttempt;

/** THE key of a close: one execution per day and attempt. */
export const closeKey = ({ workingDay, attempt }: { readonly workingDay: number; readonly attempt: number }): string =>
  `${workingDay}/${attempt}`;

/** THE day close's definition: `day-close@1`, payload the working day that closed and the attempt, keyed by both. */
export const dayClose = defineWorkflow({
  name: "day-close@1",
  payload: { workingDay: WorkingDay, attempt: Attempt },
  idempotencyKey: closeKey,
  success: DayCloseResult,
});

/** The record key of a day's draw: per day, never per attempt, so a day holds one `QueueDrawn`. */
export const drawKey = (workingDay: WorkingDay) => ({
  executionId: `day-close@1/${workingDay}`,
  stepName: drawQueueStep,
});

/** The record key of a day's `DayClosed`: per day, never per attempt, so a day holds one `DayClosed`. */
export const closedKey = (workingDay: WorkingDay) => ({
  executionId: `day-close@1/${workingDay}`,
  stepName: closeDayStep,
});

/** What the step `close-day` returns: always 1, the day closed, on every run and attempt (INV-5). */
export const ClosedResult = Schema.Literal(1);

/** The counts of a stored draw. */
const countsOf = (drawn: QueueDrawn): DayCloseResult => ({ items: drawn.items.length, excess: drawn.excess });

/** The record positions a draw considers: after `from`, up to and including `to`, which it records (REQ-527). */
export interface ReadRange {
  readonly from: number;
  readonly to: number;
}

/**
 * THE read range of the draw of `workingDay` (REQ-527, REQ-528), read under the draw's lock. `from` is the highest
 * `recordPosition` of any recorded draw (0 if none): no decision is considered by two draws. `to` stops before the
 * first decision after `from` stamped with a later working day, so a decision of a later day is never skipped: the
 * next draw starts at or before it. With none, `to` is the record's last position (never below `from`).
 */
export const readRange = (workingDay: WorkingDay) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const [previous] = yield* db
      .select({
        from: sql<string | number | null>`max((${events.payload}->>'recordPosition')::bigint)`,
      })
      .from(events)
      .where(eq(events.type, "QueueDrawn"));
    const from = Number(previous?.from ?? 0);
    const [later] = yield* db
      .select({ position: sql<string | number | null>`min(${events.position})` })
      .from(events)
      .where(and(eq(events.type, "DecisionIssued"), gt(events.position, from), gt(events.workingDay, workingDay)));
    if (later?.position != null) return { from, to: Number(later.position) - 1 } satisfies ReadRange;
    const [last] = yield* db.select({ position: sql<string | number | null>`max(${events.position})` }).from(events);
    return { from, to: Math.max(from, Number(last?.position ?? 0)) } satisfies ReadRange;
  });

/** One decision the draw considers: the job as the jobs projection holds it, and the decision's day (its stamp). */
interface Considered {
  readonly day: number;
  readonly job: DayJob<string>;
}

/**
 * The decisions the draw of `workingDay` considers (REQ-528): the `DecisionIssued` events in the range whose stamp is
 * at most the day and at least the database's first working day, in record order, joined to the jobs projection for
 * the kind, the level and the decision. Each
 * keeps its own day, the event's stamp (INV-15). The bound is the event's position, never `jobs.last_position`.
 */
const consideredDecisions = (workingDay: WorkingDay, range: ReadRange) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const { mode } = yield* (yield* Calendar).databaseMode;
    const rows = yield* db
      .select({
        day: events.workingDay,
        jobId: jobs.jobId,
        kind: jobs.kind,
        level: jobs.level,
        decision: jobs.decision,
      })
      .from(events)
      .innerJoin(jobs, eq(jobs.jobId, events.jobId))
      .where(
        and(
          eq(events.type, "DecisionIssued"),
          gt(events.position, range.from),
          lte(events.position, range.to),
          lte(events.workingDay, workingDay),
          // A live database's days start at 1: a decision stamped before (day 0) has no day to be drawn under.
          gte(events.workingDay, firstWorkingDay(mode)),
          isNotNull(jobs.decision),
        ),
      )
      .orderBy(asc(events.position));
    const decodeLevel = Schema.decodeUnknownEffect(Level);
    return yield* Effect.forEach(rows, (row) =>
      Effect.gen(function* () {
        const job: DayJob<string> = {
          jobId: JobId.make(row.jobId),
          outcome: row.decision ?? "",
          ...(row.kind === null ? {} : { kind: Kind.make(row.kind) }),
          ...(row.level === null ? {} : { level: yield* decodeLevel(row.level) }),
        };
        const considered: Considered = { day: row.day, job };
        return considered;
      }),
    );
  });

/** Verdicts on jobs of `kind` after the latest `PromotionSigned` naming it (all of them if none names it). */
const judgedSinceEarned = (kind: Kind) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const signed = yield* db
      .select({ position: events.position, payload: events.payload })
      .from(events)
      .where(eq(events.type, "PromotionSigned"));
    const earnedAt = signed
      .filter((row) => ((row.payload as { readonly kinds?: ReadonlyArray<string> }).kinds ?? []).includes(kind))
      .reduce((latest, row) => Math.max(latest, row.position), 0);
    const verdicts = yield* db
      .select({ jobId: events.jobId, position: events.position })
      .from(events)
      .innerJoin(jobs, eq(jobs.jobId, events.jobId))
      .where(and(eq(events.type, "VerdictReceived"), eq(jobs.kind, kind)));
    return new Set(verdicts.filter((row) => row.position > earnedAt).map((row) => row.jobId)).size;
  });

/** Reads every changeable input of the draw (REQ-525): the settings, the earned kinds and each earned kind's rate. */
const readInputs = Effect.gen(function* () {
  const values = yield* (yield* Settings).values;
  const earnedKinds = yield* (yield* Ladder).earnedKinds;
  const rates: Array<DrawInputs["rates"][number]> = [];
  for (const kind of earnedKinds) {
    const judged = yield* judgedSinceEarned(kind);
    rates.push({ kind, judgedSinceEarned: judged, percent: samplingRate(values.burnIn, judged) });
  }
  const inputs: DrawInputs = {
    queueCapacity: values.queueCapacity,
    mixedInPercent: values.mixedInPercent,
    burnIn: values.burnIn,
    goldenSet: values.goldenSet,
    kindsBeingEarned: values.kindsBeingEarned,
    earnedKinds,
    rates,
  };
  return inputs;
});

/** The rule's inputs from a draw's recorded inputs, on `workingDay`'s rank, with `golden` and `queueCapacity`. */
const ruleInput = (
  workingDay: WorkingDay,
  inputs: DrawInputs,
  jobsOfDay: ReadonlyArray<DayJob<string>>,
  goldenSet: DrawInputs["goldenSet"],
  queueCapacity: number,
): QueueDrawInput<string> => ({
  workingDay,
  jobs: jobsOfDay,
  rates: new Map(inputs.rates.map((rate) => [rate.kind, rate.percent])),
  queueCapacity,
  mixedInPercent: inputs.mixedInPercent,
  kindsBeingEarned: inputs.kindsBeingEarned,
  goldenSet,
});

/**
 * How many late items of day `day` later draws already hold: the queue rows filed under a later day whose job was
 * decided on `day`.
 */
const lateItemsDrawn = (day: WorkingDay) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const [row] = yield* db
      .select({ n: sql<number>`count(*)::int` })
      .from(queue)
      .innerJoin(jobs, eq(jobs.jobId, queue.jobId))
      .where(and(gt(queue.workingDay, day), eq(jobs.decidedDay, day)));
    return Number(row?.n ?? 0);
  });

/**
 * THE draw over every considered decision (REQ-528), grouped by the decision's day. The day's own group is drawn with
 * the inputs this draw read, golden set included. The group of an earlier day d (late decisions) is drawn on d's rank
 * with d's RECORDED inputs, no golden items, and the capacity d's own draw and d's late items already drawn by later
 * draws left: `max(0, capacity − items − late items drawn)`. As
 * everywhere the capacity cuts only the kinds being earned; solo and the mix are never cut. Day d always has its draw
 * (days close in order, REQ-533: d is closed, so drawn); if it has none, the draw fails `EarlierDayNotClosed` and
 * appends nothing, never
 * drawing d under another day's inputs.
 *
 * Items: the day's own, then each late group's by ascending day, each in its draw's order; a job already taken (a
 * golden item of the day's own draw) is not taken twice. The excess is the sum of the groups' excesses.
 */
export const drawAll = (
  pack: QueueDrawPack<string>,
  workingDay: WorkingDay,
  considered: ReadonlyArray<Considered>,
  inputs: DrawInputs,
) =>
  Effect.gen(function* () {
    const byDay = new Map<number, Array<DayJob<string>>>();
    for (const { day, job } of considered) {
      const group = byDay.get(day) ?? [];
      group.push(job);
      byDay.set(day, group);
    }
    const own = drawQueue(
      pack,
      ruleInput(workingDay, inputs, byDay.get(workingDay) ?? [], inputs.goldenSet, inputs.queueCapacity),
    );
    const items: Array<QueueItem> = [...own.items];
    const taken = new Set<string>(items.map((item) => item.jobId));
    let excess = own.excess;
    const lateDays = [...byDay.keys()].filter((day) => day < workingDay).sort((a, b) => a - b);
    for (const day of lateDays) {
      const lateDay = WorkingDay.make(day);
      const recorded = yield* drawnOf(lateDay);
      if (recorded === undefined) return yield* new EarlierDayNotClosed();
      const capacity = Math.max(
        0,
        recorded.inputs.queueCapacity - recorded.items.length - (yield* lateItemsDrawn(lateDay)),
      );
      const late = drawQueue(pack, ruleInput(lateDay, recorded.inputs, byDay.get(day) ?? [], [], capacity));
      for (const item of late.items) {
        if (taken.has(item.jobId)) continue;
        taken.add(item.jobId);
        items.push(item);
      }
      excess += late.excess;
    }
    return { items, excess };
  });

/**
 * The step `draw-queue`: the recorded draw of the day, or a new one, appended under the day's key ({@link drawKey}).
 * A drawn day returns its recorded draw and takes no lock, reads no input and appends nothing (REQ-163, REQ-525,
 * INV-5), whatever the attempt.
 *
 * A new draw is ONE transaction under `LOCK TABLE record.events IN SHARE ROW EXCLUSIVE MODE` (REQ-527, REQ-528): it
 * waits for every open append (a position is given at insert, not at commit), blocks new ones until it commits, and
 * conflicts with itself, so draws are serialised. Inside: the day's draw again (a racing close may have appended it),
 * the earlier days' closes (REQ-533, REQ-542: it fails `EarlierDayNotClosed` and appends nothing if one has no
 * `DayClosed`), the read
 * range, the considered decisions, the inputs, the draw and its append. Nothing else: no model call, no workflow call.
 */
export const drawTheQueue = (workingDay: WorkingDay) =>
  Effect.gen(function* () {
    const recorded = yield* drawnOf(workingDay);
    if (recorded !== undefined) return countsOf(recorded);

    const db = yield* Db;
    const pack = yield* Pack;
    const record = yield* Record;
    return yield* db.transaction(() =>
      Effect.gen(function* () {
        yield* db.execute(sql`LOCK TABLE record.events IN SHARE ROW EXCLUSIVE MODE`);
        const raced = yield* drawnOf(workingDay);
        if (raced !== undefined) return countsOf(raced);
        if ((yield* unclosedEarlierDays(workingDay)) > 0) return yield* new EarlierDayNotClosed();

        const range = yield* readRange(workingDay);
        const considered = yield* consideredDecisions(workingDay, range);
        const inputs = yield* readInputs;
        const draw = yield* drawAll(pack, workingDay, considered, inputs);
        const event: QueueDrawn = {
          _tag: "QueueDrawn",
          workingDay,
          items: draw.items,
          excess: draw.excess,
          inputs,
          recordPosition: range.to,
        };
        const { stored } = yield* record.append({
          event: event as PackEvent,
          key: drawKey(workingDay),
        });
        return countsOf(stored.event as QueueDrawn);
      }),
    );
  });

/**
 * The step `close-day` (REQ-540, REQ-550): appends the day's `DayClosed`, with the attempt whose close completed it,
 * under its key ({@link closedKey}). A rerun or a later attempt appends nothing (Record ignores a keyed repeat), so the
 * record keeps the first attempt that closed the day. Returns 1 whatever it appended (INV-5).
 */
export const closeTheDay = (workingDay: WorkingDay, attempt: CloseAttempt) =>
  Effect.gen(function* () {
    const record = yield* Record;
    const event: DayClosed = { _tag: "DayClosed", workingDay, attempt };
    yield* record.append({ event: event as PackEvent, key: closedKey(workingDay) });
    return 1 as const;
  });

/** THE day close's body: the draw, the alarm, the day's `DayClosed`, then the catch-up. */
export const dayCloseBody = ({
  workingDay,
  attempt,
}: {
  readonly workingDay: WorkingDay;
  readonly attempt: CloseAttempt;
}) =>
  Effect.gen(function* () {
    const counts = yield* defineStep({
      name: drawQueueStep,
      success: DayCloseResult,
      execute: drawTheQueue(workingDay),
    });
    // REQ-201, REQ-480: the alarm as of the closed day demotes each earned kind whose alarm fires (story 51).
    yield* defineStep({ name: alarmStep, success: AlarmResult, execute: evaluateAlarm(workingDay) });
    // REQ-540: only a close whose draw and alarm succeeded marks its day closed; a failed alarm leaves it unclosed, so
    // the next catch-up retries it (REQ-541) and no later day draws before it (REQ-542).
    yield* defineStep({ name: closeDayStep, success: ClosedResult, execute: closeTheDay(workingDay, attempt) });
    // REQ-535: a closed day starts the next gap's close. Its failure fails the close (the day stays closed).
    yield* defineStep({ name: catchUpStep, success: NonNegativeInt, execute: startNextClose() });
    return counts;
  });

/** THE day close's handler: {@link dayCloseBody}. WORKER ONLY. */
export const dayCloseLayer = dayClose.layer(dayCloseBody);
