/**
 * The day close's alarm step (story 51, REQ-201, REQ-480; AD-5, AD-11, AD-14, AD-15, AD-23, INV-5, INV-11, INV-14,
 * INV-15, INV-26): `evaluate-alarm` runs the pure `alarm` rule as of the closed day for every kind the ladder holds as
 * earned, and appends `KindDemoted` for each kind whose alarm fires. A demotion needs no review (AD-11): no review row
 * is written.
 *
 * In ONE transaction under `LOCK TABLE record.events IN SHARE ROW EXCLUSIVE MODE`, as the draw takes it, so a
 * concurrent close's alarm step or draw is serialised against this one:
 *
 * 1. the earned kinds from the ladder projection (`Ladder.earnedKinds`, current state: a demotion stamped after the
 *    closed day is seen, so a demoted kind is never demoted again, REQ-480);
 * 2. every event the alarm and the ladder read (decisions, draws, kinds, verdicts, promotions, demotions, overrides),
 *    of all days, in record order; the rules filter by `asOf`;
 * 3. the ladder now and as of the closed day. A kind whose current grant is not the grant the closed day's events see
 *    (a newer `PromotionSigned` re-earned it since) is skipped: the closed day's decisions belong to an older grant;
 * 4. per kind left, `alarm(pack, events, {kind, asOf: workingDay})`; when it fires, `KindDemoted` with the live
 *    version and what the firing window read (its days, counted errors, judged), keyed per day and kind
 *    ({@link demotionKey}), so a rerun or a later attempt appends nothing (INV-5).
 *
 * It returns a count only, read from the record so a rerun or a later attempt returns the same: `demoted`, the
 * `KindDemoted` stored under this day's keys.
 *
 * A `RangeError` from a rule is a defect; the step's seal tags it.
 */
import { Db } from "@kernel/db/Db";
import { events } from "@kernel/db/schema/record";
import type { KindDemoted } from "@kernel/domain/events/ladder";
import { NonNegativeInt } from "@kernel/domain/numbers";
import type { Kind, WorkingDay } from "@kernel/domain/vocabulary";
import { and, asc, eq, inArray, like, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { Ladder } from "../../ladder/Ladder.js";
import { Pack } from "../../pack.js";
import type { PackEvent } from "../../record/projection.js";
import { Record } from "../../record/Record.js";
import { alarm } from "../../rules/alarm.js";
import type { RecordedEvent } from "../../rules/judgedPool.js";
import { ladder } from "../../rules/ladder.js";

/** The day close's alarm step, after the draw and before the catch-up. Frozen with the workflow's name. */
export const alarmStep = "evaluate-alarm";

/** The record key of a day's demotion of a kind: per day and kind, never per attempt. */
export const demotionKey = (workingDay: WorkingDay, kind: Kind) => ({
  executionId: `day-close@1/${workingDay}`,
  stepName: `${alarmStep}/${kind}`,
});

/** What the alarm step returns: counts only (INV-5). */
export const AlarmResult = Schema.Struct({ demoted: NonNegativeInt });
export type AlarmResult = typeof AlarmResult.Type;

/** The events the alarm rule reads, its `judgedPool` and its `ladder` included. */
export const alarmEventTypes = [
  "DecisionIssued",
  "QueueDrawn",
  "KindDerived",
  "VerdictReceived",
  "PromotionSigned",
  "KindDemoted",
  "KindOverridden",
] as const;

/** Every event the alarm reads, of all days, in record order, each beside its working day. */
const alarmEvents = Effect.gen(function* () {
  const db = yield* Db;
  const rows = yield* db
    .select({ workingDay: events.workingDay, payload: events.payload })
    .from(events)
    .where(inArray(events.type, [...alarmEventTypes]))
    .orderBy(asc(events.position));
  // The rules read each payload's `_tag` and fields; a payload is the encoded event.
  return rows.map(
    (row): RecordedEvent => ({ workingDay: row.workingDay, event: row.payload as { readonly _tag: string } }),
  );
});

/** The kinds this day's alarm step has demoted: the `KindDemoted` stored under this day's keys. */
const demotedOn = (workingDay: WorkingDay) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const key = demotionKey(workingDay, "" as Kind);
    const rows = yield* db
      .select({ payload: events.payload })
      .from(events)
      .where(
        and(
          eq(events.type, "KindDemoted"),
          eq(events.executionId, key.executionId),
          like(events.stepName, `${alarmStep}/%`),
        ),
      );
    return new Set(rows.map((row) => (row.payload as { readonly kind: string }).kind));
  });

/** The step `evaluate-alarm` of the close of `workingDay`. */
export const evaluateAlarm = (workingDay: WorkingDay) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const pack = yield* Pack;
    const record = yield* Record;
    const earnedKinds = yield* Ladder;
    return yield* db.transaction(() =>
      Effect.gen(function* () {
        yield* db.execute(sql`LOCK TABLE record.events IN SHARE ROW EXCLUSIVE MODE`);
        const earned = yield* earnedKinds.earnedKinds;
        const recorded = yield* alarmEvents;
        const maxDay = recorded.reduce((max: number, { workingDay: day }) => Math.max(max, day), workingDay);
        const current = ladder(recorded, maxDay);
        const then = ladder(recorded, workingDay);
        for (const kind of earned) {
          // A demotion names the live version; without one no kind can be earned.
          const liveVersion = current.liveVersion;
          if (liveVersion === undefined) continue;
          const earnedAt = current.earnedAt.get(kind);
          // The stale-grant guard: the closed day's events must see the current grant.
          if (earnedAt === undefined || then.earnedAt.get(kind) !== earnedAt) continue;
          const fired = alarm(pack, recorded, { kind, asOf: workingDay }).fired;
          if (fired === undefined) continue;
          const event: KindDemoted = {
            _tag: "KindDemoted",
            kind,
            bundleVersionId: liveVersion,
            windowDays: fired.windowDays,
            countedErrors: fired.countedErrors,
            judged: fired.judged,
          };
          yield* record.append({ event: event as PackEvent, key: demotionKey(workingDay, kind) });
        }
        const demoted = yield* demotedOn(workingDay);
        const result: AlarmResult = { demoted: demoted.size };
        return result;
      }),
    );
  });
