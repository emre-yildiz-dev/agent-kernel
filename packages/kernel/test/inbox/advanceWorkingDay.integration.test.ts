/**
 * The working day's advance through the Inbox (story 39): REQ-160, REQ-161, REQ-283, INV-4. Two fresh databases, one
 * in simulation mode and one in live mode, each with its mode and anchor applied as the bootstrap would leave them.
 * The live Calendar reads them; `day-close@1` is registered on the in-memory engine, and the Inbox only starts it.
 */
import { expect, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { events } from "@kernel/db/schema/record";
import { operatorChanges } from "@kernel/db/schema/settings";
import type { Principal } from "@kernel/domain/api/session";
import { UserId } from "@kernel/domain/ids";
import type { Mode } from "@kernel/domain/messages/out/exports/session";
import { WorkingDay } from "@kernel/domain/vocabulary";
import { WorkflowTestLive } from "@kernel/durable/testing";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Inbox } from "@kernel/kernel/inbox/Inbox";
import { Ladder } from "@kernel/kernel/ladder/Ladder";
import { Reviews } from "@kernel/kernel/memory/Reviews";
import { packLayer } from "@kernel/kernel/pack";
import { Record } from "@kernel/kernel/record/Record";
import { OperatorChanges } from "@kernel/kernel/settings/OperatorChanges";
import { Settings } from "@kernel/kernel/settings/Settings";
import { advanceWorkingDay } from "@kernel/kernel/settings/workingDay";
import { dayClose } from "@kernel/kernel/workflows/day-close/dayClose";
import { walkOf } from "@kernel/kernel/workflows/walk";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { stubBundleVersion, stubModels, stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { asc, eq } from "drizzle-orm";
import { DateTime, Effect, Layer, Option } from "effect";
import { TestClock } from "effect/testing";
import {
  allDraws,
  closedOf,
  closeOrder,
  closeStateOf,
  closeSucceeded,
  closeWatchLayer,
  drawsOf,
  watchedDayCloseLayer,
} from "../workflows/dayCloseSupport.js";

const walk = walkOf(stubPack);

const operator: Principal = { userId: UserId.make(Bun.randomUUIDv7()), role: "operator" };

/** Applies the database's mode and anchor date, as the bootstrap leaves them. */
const fixMode = (mode: Mode) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const now = new Date();
    for (const [setting, value] of [
      ["mode", mode],
      ["anchorDate", "2026-12-07"],
    ] as const) {
      yield* db.insert(operatorChanges).values({
        id: Bun.randomUUIDv7(),
        setting,
        value,
        proposer: "bootstrap",
        why: "The database's bootstrap.",
        loosens: false,
        workingDay: 0,
        proposedAt: now,
        appliedAt: now,
      });
    }
  });

/** The Inbox over the live Calendar of the file's database, with `day-close@1` on a fresh in-memory engine. */
const env = () => {
  const base = Layer.mergeAll(Calendar.layer, packLayer(stubPack));
  const services = Layer.mergeAll(
    Record.layer,
    Settings.fixed({ bundle: stubBundleVersion, policy: stubPolicyVersion, models: stubModels }),
    Ladder.empty,
  ).pipe(Layer.provideMerge(base));
  const engine = watchedDayCloseLayer.pipe(
    Layer.provideMerge(WorkflowTestLive),
    Layer.provideMerge(Layer.merge(services, closeWatchLayer)),
  );
  return Layer.mergeAll(Inbox.layer(walk.workflow).pipe(Layer.provide(Reviews.layer)), OperatorChanges.layer).pipe(
    Layer.provideMerge(engine),
  );
};

const advance = (why = "Next simulated day.") =>
  Effect.gen(function* () {
    const inbox = yield* Inbox;
    return yield* inbox.accept({ _tag: "AdvanceWorkingDay", why }, operator);
  });

/** Every stored `WorkingDayAdvanced`, with its stamp. */
const advances = Effect.gen(function* () {
  const db = yield* Db;
  const rows = yield* db
    .select({ payload: events.payload, stamped: events.workingDay })
    .from(events)
    .where(eq(events.type, "WorkingDayAdvanced"))
    .orderBy(asc(events.position));
  return rows.map((row) => ({ ...(row.payload as object), stamped: row.stamped }));
});

/** Every `workingDay` change row. */
const dayRows = Effect.gen(function* () {
  const db = yield* Db;
  return yield* db
    .select({
      value: operatorChanges.value,
      proposer: operatorChanges.proposer,
      workingDay: operatorChanges.workingDay,
      loosens: operatorChanges.loosens,
      applied: operatorChanges.appliedAt,
    })
    .from(operatorChanges)
    .where(eq(operatorChanges.setting, "workingDay"))
    .orderBy(asc(operatorChanges.id));
});

/**
 * "complete" when the close of the day (attempt 1) ends in success, awaited by its end on the engine whoever started
 * it; never started here, so a close nobody starts fails the test on its timeout. No poll, no live wait.
 */
const closeOf = (day: number) =>
  Effect.map(closeSucceeded(day), (ok) => (ok ? ("complete" as const) : ("failed" as const)));

layer(freshDatabaseLayer("advance_sim"), { timeout: 120_000 })("The working day's advance: simulation", (it) => {
  it.effect("REQ-160/REQ-283: two advances move the Calendar from 0 to 2, and each closes the day that ended", () =>
    Effect.gen(function* () {
      yield* fixMode("simulation");
      yield* Effect.gen(function* () {
        const calendar = yield* Calendar;
        expect(yield* calendar.workingDay).toBe(0);

        expect(yield* advance()).toEqual({});
        expect(yield* calendar.workingDay).toBe(1);
        expect(yield* closeOf(0)).toBe("complete");
        // Day 1 has not ended: no close of it was started.
        expect(yield* closeStateOf(1)).toBe("none");

        yield* TestClock.adjust("1 second");
        expect(yield* advance("The day after.")).toEqual({});
        expect(yield* calendar.workingDay).toBe(2);
        expect(yield* closeOf(1)).toBe("complete");

        // Each event names the new day and is stamped with the day that ended.
        expect(yield* advances).toEqual([
          { _tag: "WorkingDayAdvanced", workingDay: 1, by: operator.userId, stamped: 0 },
          { _tag: "WorkingDayAdvanced", workingDay: 2, by: operator.userId, stamped: 1 },
        ]);
        const rows = yield* dayRows;
        expect(rows.map(({ applied, ...row }) => ({ ...row, applied: applied !== null }))).toEqual([
          { value: 1, proposer: `user:${operator.userId}`, workingDay: 0, loosens: false, applied: true },
          { value: 2, proposer: `user:${operator.userId}`, workingDay: 1, loosens: false, applied: true },
        ]);
        expect(DateTime.toEpochMillis(DateTime.fromDateUnsafe(rows[1]?.applied as Date))).toBeGreaterThan(
          DateTime.toEpochMillis(DateTime.fromDateUnsafe(rows[0]?.applied as Date)),
        );

        // The close drew each day once, and filed the draw under the day that closed; then it closed the day.
        for (const day of [0, 1]) {
          const draws = yield* drawsOf(day);
          expect(draws).toHaveLength(1);
          expect(draws[0]?.drawn.workingDay).toBe(day);
          expect(yield* closedOf(day)).toHaveLength(1);
        }
      }).pipe(Effect.provide(env()));
    }),
  );

  it.effect(
    "REQ-534: an advance with an earlier day not closed runs the catch-up for it; with none, it closes its day at once",
    () =>
      Effect.gen(function* () {
        yield* Effect.gen(function* () {
          // The writer alone moves 2 → 3: day 2 is left unclosed.
          expect(yield* advanceWorkingDay({ by: operator.userId, why: "No close." })).toBe(2);
          expect(yield* drawsOf(2)).toEqual([]);

          // The advance 3 → 4 ends day 3 while day 2 is not closed: it starts the lowest unclosed day's close, day 2's,
          // and that close's own catch-up then closes day 3 (REQ-535).
          expect(yield* advance("Day 2 is still not closed.")).toEqual({});
          expect(yield* closeOf(2)).toBe("complete");
          expect(yield* closeOf(3)).toBe("complete");
          const order = (yield* allDraws).map(({ drawn }) => drawn.workingDay);
          expect(order).toEqual([0, 1, 2, 3]);
          expect(yield* closeOrder).toEqual([0, 1, 2, 3]);

          // Every earlier day is closed: the advance 4 → 5 closes day 4 at once.
          expect(yield* advance("All closed.")).toEqual({});
          expect(yield* closeOf(4)).toBe("complete");
          expect(yield* drawsOf(4)).toHaveLength(1);
        }).pipe(Effect.provide(env()));
      }),
  );

  it.effect("the settings store still refuses to write the working day", () =>
    Effect.gen(function* () {
      const store = yield* OperatorChanges;
      const refused = yield* Effect.flip(
        store.propose({ setting: "workingDay", value: 9, who: operator.userId, why: "a test" }),
      );
      expect(refused._tag).toBe("UnknownSetting");
    }).pipe(Effect.provide(env())),
  );
});

layer(freshDatabaseLayer("advance_live"), { timeout: 120_000 })("The working day's advance: live", (it) => {
  it.effect("REQ-161: a live database refuses the advance with ModeMismatch: no event, no row, no close", () =>
    Effect.gen(function* () {
      yield* fixMode("live");
      yield* Effect.gen(function* () {
        const refused = yield* Effect.flip(advance());
        expect(refused._tag).toBe("ModeMismatch");
        expect(yield* advances).toEqual([]);
        expect(yield* dayRows).toEqual([]);
        // No close was started: no day has an execution on this engine.
        for (const day of [0, 1, 2]) {
          const executionId = yield* dayClose.executionId({ workingDay: WorkingDay.make(day), attempt: 1 });
          expect(yield* dayClose.poll(executionId)).toEqual(Option.none());
        }
      }).pipe(Effect.provide(env()));
    }),
  );
});
