/**
 * The ladder projection (story 48, REQ-181, AD-2, AD-14): a cache of story 47's `ladder` rule, one row per kind that
 * was ever earned. On a ladder event (`PromotionSigned`, `KindDemoted`, `KindOverridden`) it reloads the ladder events
 * up to that event's record position, folds them with the rule as of the event's working day, and upserts each kind
 * whose `earned` changed, or that this event earned anew (the rule's `earnedAt`), with the day and the position of the
 * change. Append and rebuild share this fold, so the
 * rows equal the rule's answer. Every other event is ignored.
 */
import { Db } from "@kernel/db/Db";
import { ladder as ladderTable } from "@kernel/db/schema/projection";
import { events } from "@kernel/db/schema/record";
import type { Kind } from "@kernel/domain/vocabulary";
import { and, asc, inArray, lte } from "drizzle-orm";
import { Effect } from "effect";
import { ladder } from "../rules/ladder.js";
import { narrow, unavailable } from "./errors.js";
import type { Projection, StoredEvent } from "./projection.js";

/** The events the ladder rule folds. */
export const ladderEventTypes = ["PromotionSigned", "KindDemoted", "KindOverridden"] as const;

const isLadderEvent = (type: string): boolean => (ladderEventTypes as ReadonlyArray<string>).includes(type);

const apply = Effect.fnUntraced(function* (stored: StoredEvent) {
  if (!isLadderEvent(stored.type)) return;
  const db = yield* Db;
  const rows = yield* db
    .select({ workingDay: events.workingDay, payload: events.payload })
    .from(events)
    .where(and(inArray(events.type, [...ladderEventTypes]), lte(events.position, stored.position)))
    .orderBy(asc(events.position));
  // The rule reads each payload's `_tag` and fields; a payload is the encoded event.
  const folded = ladder(
    rows.map((row) => ({ workingDay: row.workingDay, event: row.payload as { readonly _tag: string } })),
    stored.workingDay,
  );
  const known = yield* db.select({ kind: ladderTable.kind, earned: ladderTable.earned }).from(ladderTable);
  const was = new Map(known.map((row) => [row.kind, row.earned]));
  const kinds = new Set<string>([...was.keys(), ...folded.earned]);
  for (const kind of kinds) {
    const earned = folded.earned.has(kind as Kind);
    // Earned anew by this event, even if it was earned already: a fresh grant. The rule's `earnedAt` is an index into
    // the folded events, whose last one is this event.
    const granted = folded.earnedAt.get(kind as Kind) === rows.length - 1;
    // Otherwise unchanged: a stored row with the same answer, or no row and not earned.
    if (!granted && (was.get(kind) ?? false) === earned) continue;
    const row = { earned, changedDay: stored.workingDay, lastPosition: stored.position };
    yield* db
      .insert(ladderTable)
      .values({ kind, ...row })
      .onConflictDoUpdate({ target: ladderTable.kind, set: row });
  }
});

export const ladderProjection: Projection = {
  name: "ladder",
  apply: (stored) => narrow(apply(stored)),
  clear: unavailable(Db.use((db) => db.delete(ladderTable))),
};

/** The kinds the projection holds as earned. */
export const earnedKindsOf = unavailable(
  Effect.gen(function* () {
    const db = yield* Db;
    const rows = yield* db.select({ kind: ladderTable.kind, earned: ladderTable.earned }).from(ladderTable);
    return rows.filter((row) => row.earned).map((row) => row.kind as Kind);
  }),
);
