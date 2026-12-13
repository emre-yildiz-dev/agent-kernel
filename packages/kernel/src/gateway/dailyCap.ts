/**
 * The daily cap (story 27, REQ-147, architecture "Spend limits"): a PoC operations rail on real provider spend per
 * real UTC day, in both modes. Past it, the gateway refuses every call to a non-scripted provider before any request,
 * as `ModelCallFailed{daily-cap}`.
 *
 * - The day is `[00:00, 24:00)` UTC of `DateTime.now`, the clock Record stamps `recorded_at` with (never SQL `now()`),
 *   so a test on `TestClock` holds.
 * - The day's spend is the sum of the converted cost of every `ModelCallMetered` recorded in the day whose
 *   `ModelCallStarted` (same call id) names a provider other than `scripted`. A scripted call pays nothing, and the
 *   gateway never queries the sum for a scripted reference.
 * - The cap is reached at a spend equal to it (Q2, confirmed): `reachedCap(spent, cap) = spent >= cap`.
 * - Documented limit: a call without provider usage (no cost) adds nothing to the day's sum. Concurrent calls can
 *   overshoot the cap by at most their own spend.
 * - The sum scans `record.events` by type and time: at PoC volume, no index or migration.
 */
import type { DbShape } from "@kernel/db/Db";
import { events } from "@kernel/db/schema/record";
import { and, eq, gte, lt, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { DateTime, Effect } from "effect";
import { type RecordUnavailable, unavailable } from "../record/errors.js";

const DAY_MILLIS = 24 * 60 * 60 * 1000;

/** The UTC day of `now`: its start (inclusive) and end (exclusive). */
export const utcDayOf = (now: DateTime.Utc): readonly [start: Date, end: Date] => {
  const millis = DateTime.toEpochMillis(now);
  const start = millis - (((millis % DAY_MILLIS) + DAY_MILLIS) % DAY_MILLIS);
  return [new Date(start), new Date(start + DAY_MILLIS)];
};

/** Whether a day's spend has reached the cap: at a spend equal to it, it has (Q2). */
export const reachedCap = (spentMicroUsd: number, capMicroUsd: number): boolean => spentMicroUsd >= capMicroUsd;

const started = alias(events, "started");

/**
 * The converted cost, in micro-USD, of the non-scripted calls metered in the UTC day of `now`. A database failure is
 * `RecordUnavailable`, its cause dropped.
 */
export const spentToday = (db: DbShape, now: DateTime.Utc): Effect.Effect<number, RecordUnavailable> =>
  unavailable(
    Effect.gen(function* () {
      const [start, end] = utcDayOf(now);
      const rows = yield* db
        .select({
          spent: sql<string>`COALESCE(SUM((${events.payload}->'cost'->>'microUsd')::bigint), 0)::text`,
        })
        .from(events)
        .innerJoin(started, and(eq(started.callId, events.callId), eq(started.type, "ModelCallStarted")))
        .where(
          and(
            eq(events.type, "ModelCallMetered"),
            gte(events.recordedAt, start),
            lt(events.recordedAt, end),
            sql`${started.payload}->'model'->>'provider' <> 'scripted'`,
          ),
        );
      return Number(rows[0]?.spent ?? "0");
    }),
  );
