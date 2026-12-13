/**
 * The working day's writer (story 39, REQ-160, REQ-161, AD-13, AD-15): the one writer of the `workingDay` setting,
 * which the operator-change store refuses. Simulation mode only; a live database is refused `ModeMismatch` before
 * anything is written.
 *
 * One transaction under an advisory lock, so two advances cannot read the same day: read the latest applied
 * `workingDay` (0 if none), append `WorkingDayAdvanced { workingDay: N + 1, by }`, then insert the applied change
 * (`proposer user:<id>`, `loosens false`, `working_day N`). The append comes first, so the Calendar, which reads the
 * same transaction's connection, stamps the event with N, the day that closes. Returns N.
 */
import { Db } from "@kernel/db/Db";
import { operatorChanges } from "@kernel/db/schema/settings";
import type { UserId } from "@kernel/domain/ids";
import { WorkingDay } from "@kernel/domain/vocabulary";
import { sql } from "drizzle-orm";
import { Cause, DateTime, Effect, Schema } from "effect";
import { Calendar } from "../calendar/Calendar.js";
import { EventRefused, RecordUnavailable } from "../record/errors.js";
import { Record } from "../record/Record.js";
import { ModeMismatch, SettingsUnavailable } from "./errors.js";
import { latestApplied } from "./Settings.js";

/** The advisory lock every advance of the working day takes for its transaction. A fixed bigint constant. */
export const WORKING_DAY_LOCK = 3_900_039;

export interface AdvanceInput {
  /** The principal, never a payload field (AD-17). */
  readonly by: UserId;
  readonly why: string;
}

export type AdvanceError = ModeMismatch | EventRefused | RecordUnavailable | SettingsUnavailable;

/**
 * The writer's one narrowing point: its own tags and Record's pass through, an interruption stays one, and every other
 * failure or defect becomes `SettingsUnavailable` with its cause dropped (a Drizzle error holds bound parameters).
 */
const seal = <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, AdvanceError, R> =>
  Effect.catchCause(self, (cause): Effect.Effect<never, AdvanceError> => {
    if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
    for (const reason of cause.reasons) {
      if (
        Cause.isFailReason(reason) &&
        (reason.error instanceof ModeMismatch ||
          reason.error instanceof EventRefused ||
          reason.error instanceof RecordUnavailable ||
          reason.error instanceof SettingsUnavailable)
      ) {
        return Effect.fail(reason.error);
      }
    }
    return Effect.fail(new SettingsUnavailable());
  });

/** Advances the simulated working day by one and returns the day that closed. */
export const advanceWorkingDay = (input: AdvanceInput) =>
  seal(
    Effect.gen(function* () {
      const db = yield* Db;
      const record = yield* Record;
      const calendar = yield* Calendar;
      const { mode } = yield* calendar.databaseMode;
      if (mode !== "simulation") return yield* new ModeMismatch();
      return yield* db.transaction(() =>
        Effect.gen(function* () {
          yield* db.execute(sql`select pg_advisory_xact_lock(${sql.raw(String(WORKING_DAY_LOCK))})`);
          const latest = yield* latestApplied(db, "workingDay");
          const closed =
            latest === undefined ? WorkingDay.make(0) : yield* Schema.decodeUnknownEffect(WorkingDay)(latest.value);
          const next = WorkingDay.make(closed + 1);
          yield* record.append({ event: { _tag: "WorkingDayAdvanced", workingDay: next, by: input.by } });
          const now = DateTime.toDateUtc(yield* calendar.now);
          yield* db.insert(operatorChanges).values({
            id: Bun.randomUUIDv7(),
            setting: "workingDay",
            value: next,
            proposer: `user:${input.by}`,
            why: input.why,
            loosens: false,
            workingDay: closed,
            proposedAt: now,
            appliedAt: now,
          });
          return closed;
        }),
      );
    }),
  );
