/**
 * The queue projection (story 39, AD-2, INV-15): finance's queue of each working day, as drawn. One row per drawn item,
 * folded from `QueueDrawn`: the day is the event's own `workingDay`, the day that closed, never the stamp (the Calendar
 * has already moved on when the close runs), and the position is the item's index in the draw. Append and rebuild
 * share this fold. `drawnOf` finds a day's draw in the record by the same day.
 */
import { Db } from "@kernel/db/Db";
import { queue } from "@kernel/db/schema/projection";
import { events } from "@kernel/db/schema/record";
import { QueueDrawn } from "@kernel/domain/events/queue";
import type { WorkingDay } from "@kernel/domain/vocabulary";
import { and, asc, eq, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { narrow, unavailable } from "./errors.js";
import type { Projection, StoredEvent } from "./projection.js";

const apply = Effect.fnUntraced(function* (stored: StoredEvent) {
  const event = stored.event;
  if (event._tag !== "QueueDrawn" || event.items.length === 0) return;
  const db = yield* Db;
  yield* db.insert(queue).values(
    event.items.map((item, position) => ({
      workingDay: event.workingDay,
      jobId: item.jobId,
      position,
      stratum: item.stratum,
    })),
  );
});

export const queueProjection: Projection = {
  name: "queue",
  apply: (stored) => narrow(apply(stored)),
  clear: unavailable(Db.use((db) => db.delete(queue))),
};

const decodeDrawn = Schema.decodeUnknownEffect(Schema.toCodecJson(QueueDrawn));

/**
 * The `QueueDrawn` of a working day, found by its payload's day (the day that closed, never the stamp), or undefined.
 * Fails with the database's or the decode's error; callers narrow it.
 */
export const drawnOf = (workingDay: WorkingDay) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const rows = yield* db
      .select({ payload: events.payload })
      .from(events)
      .where(and(eq(events.type, "QueueDrawn"), sql`(${events.payload}->>'workingDay')::int = ${workingDay}`))
      .orderBy(asc(events.position))
      .limit(1);
    const row = rows[0];
    return row === undefined ? undefined : yield* decodeDrawn(row.payload);
  });
