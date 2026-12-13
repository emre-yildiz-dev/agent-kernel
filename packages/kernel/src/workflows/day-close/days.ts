/**
 * Which working days have ended and which of them are closed (story 93, story 94, REQ-526, REQ-533, REQ-534, REQ-542;
 * AD-15, INV-15): the reads the day close's catch-up, the advance's choice and the draw's in-lock check share.
 *
 * The ended days of a database start at its first working day: live, day 1 (the anchor's date; day 0 and earlier lie
 * before it, so nothing was decided on them); simulation, day 0 (the advance closes day 0). A day is closed when the
 * record holds a `DayClosed` whose payload names it (never the stamp: a day's close is stamped with a later day). The
 * close appends it at its end, after its draw and its alarm, so a closed day is drawn.
 */
import { Db } from "@kernel/db/Db";
import { events } from "@kernel/db/schema/record";
import type { Mode } from "@kernel/domain/messages/out/exports/session";
import { and, eq, gte, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { Calendar } from "../../calendar/Calendar.js";

/**
 * A day closes only after every earlier ended day is closed (REQ-533, REQ-542): one still had no `DayClosed` inside
 * the draw's lock, or an earlier day's late decisions found no recorded draw of that day.
 */
export class EarlierDayNotClosed extends Schema.TaggedError<EarlierDayNotClosed>()("EarlierDayNotClosed", {}) {}

/** The first working day of a database of `mode`: live 1, simulation 0. */
export const firstWorkingDay = (mode: Mode): number => (mode === "live" ? 1 : 0);

/** The days `first..last` (inclusive) that have no `DayClosed`, ascending, in ONE query. Empty when last < first. */
export const unclosedDays = (first: number, last: number) =>
  Effect.gen(function* () {
    if (last < first) return [];
    const db = yield* Db;
    const day = sql<number>`(${events.payload}->>'workingDay')::int`;
    const rows = yield* db
      .selectDistinct({ day })
      .from(events)
      .where(and(eq(events.type, "DayClosed"), gte(day, first), sql`${day} <= ${last}`));
    const closed = new Set(rows.map((row) => Number(row.day)));
    const missing: Array<number> = [];
    for (let d = first; d <= last; d++) if (!closed.has(d)) missing.push(d);
    return missing;
  });

/**
 * THE count of the ended days before `workingDay` that have no `DayClosed` (REQ-533, REQ-542): from the database's
 * first working day to `workingDay − 1`. The advance's choice and the draw's check inside its lock both call it.
 */
export const unclosedEarlierDays = (workingDay: number) =>
  Effect.gen(function* () {
    const { mode } = yield* (yield* Calendar).databaseMode;
    return (yield* unclosedDays(firstWorkingDay(mode), workingDay - 1)).length;
  });
