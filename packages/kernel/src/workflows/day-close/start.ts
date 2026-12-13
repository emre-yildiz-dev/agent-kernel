/**
 * Who starts which close of a day (story 93, story 94, REQ-526, REQ-533, REQ-534, REQ-535, REQ-541; architecture
 * 1.6.20, 1.6.23, INV-4). Every start passes `{ discard: true }`: nothing here waits for a close.
 *
 * - {@link startNextClose}, THE catch-up: the next attempt of the LOWEST ended working day without a `DayClosed`, and
 *   of no other day. A day whose draw is recorded but whose alarm failed has none, so it is retried. A failed attempt
 *   stays stored and visible; the next run starts the one after it. It runs in three places (architecture 1.6.21): the
 *   cron's tick, the advance when an earlier day is not closed, and the end of every successful close.
 * - {@link closeAfterAdvance}, the simulation's advance: attempt 1 of the day that ended when every earlier day is
 *   closed, else the catch-up.
 */
import { WorkingDay } from "@kernel/domain/vocabulary";
import { workingDayOf } from "@kernel/domain/workingDay";
import { DateTime, Effect, Option } from "effect";
import { Calendar } from "../../calendar/Calendar.js";
import { dayClose } from "./dayClose.js";
import { firstWorkingDay, unclosedDays, unclosedEarlierDays } from "./days.js";

/** A close to start: the day and its attempt. */
export interface NextClose {
  readonly workingDay: WorkingDay;
  readonly attempt: number;
}

/**
 * The polled state of one attempt, checked structurally (no `effect/workflow` import): none (never started, or still
 * running on the in-memory engine), "complete" (`Complete`, whatever its exit), or "suspended".
 */
const attemptState = (nextClose: NextClose) =>
  Effect.gen(function* () {
    const executionId = yield* dayClose.executionId(nextClose);
    const polled = (yield* dayClose.poll(executionId)) as Option.Option<{ readonly _tag: string }>;
    if (Option.isNone(polled)) return "none" as const;
    return polled.value._tag === "Complete" ? ("complete" as const) : ("suspended" as const);
  });

/**
 * The catch-up's choice: the lowest ended day without a `DayClosed`, and its first attempt k ≥ 1 that polls as none
 * (starting an existing key again starts nothing); past a complete attempt it tries the next. A complete attempt of a
 * day still without a `DayClosed` either failed, or succeeded before the close appended `DayClosed` (a close run
 * before story 94): either way the next attempt returns the recorded draw, runs the alarm again and closes the day.
 * Undefined when every ended day is closed, or the lowest one's attempt is suspended.
 *
 * The current day: live, the working day of `at` when given (the cron's scheduled time; a weekend instant belongs to
 * the next Monday), else the Calendar's; in simulation, the Calendar's. The ended days run from the database's first
 * working day (live 1, simulation 0) to the day before the current one.
 */
export const nextClose = (at?: DateTime.Utc) =>
  Effect.gen(function* () {
    const calendar = yield* Calendar;
    const { mode, anchorDate } = yield* calendar.databaseMode;
    const current =
      mode === "live" && at !== undefined
        ? workingDayOf(anchorDate, DateTime.toDateUtc(at))
        : yield* calendar.workingDay;
    const [lowest] = yield* unclosedDays(firstWorkingDay(mode), current - 1);
    if (lowest === undefined) return undefined;
    const workingDay = WorkingDay.make(lowest);
    for (let attempt = 1; ; attempt++) {
      const state = yield* attemptState({ workingDay, attempt });
      if (state === "none") return { workingDay, attempt } satisfies NextClose;
      if (state === "suspended") return undefined;
    }
  });

/**
 * THE catch-up (REQ-526, REQ-533, REQ-534, REQ-535, REQ-541): starts the next attempt of the lowest ended day without
 * a `DayClosed`, if any, and returns how many it started (0 or 1). Run by the cron's tick (with its scheduled time), by
 * the simulation's advance when an earlier day is not closed, and by every successful close in its step `catch-up`. The
 * start is `detached`: a close that runs it is not linked to the close it starts, so no workflow waits on another
 * (INV-4).
 */
export const startNextClose = (at?: DateTime.Utc) =>
  Effect.gen(function* () {
    const next = yield* nextClose(at);
    if (next === undefined) return 0;
    yield* dayClose.execute(next, { discard: true, detached: true });
    return 1;
  });

/**
 * THE advance's choice (REQ-534): when every day before `workingDay`, the day that ended, has its `DayClosed`,
 * attempt 1 of its close; else the catch-up, which starts the lowest unclosed day's next attempt (and each successful
 * close then starts the next, REQ-535).
 */
export const closeAfterAdvance = (workingDay: WorkingDay) =>
  Effect.gen(function* () {
    if ((yield* unclosedEarlierDays(workingDay)) > 0) return yield* startNextClose();
    yield* dayClose.execute({ workingDay, attempt: 1 }, { discard: true });
    return 1;
  });
