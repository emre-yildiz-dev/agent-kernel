/**
 * The day close (story 39): REQ-162, REQ-281, REQ-163, REQ-453, INV-5, INV-15. `day-close@1` runs on the in-memory
 * engine against the file's fresh database with the stub pack. Jobs are decided on day N under a Calendar fixed on N;
 * the day is closed under a Calendar fixed on N + 1, as after an advance, so the stamp and the closed day differ and
 * only the payload's day can be right. Each test uses its own working days: the file's database is shared.
 */
import { expect, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { events } from "@kernel/db/schema/record";
import type { QueueDrawn } from "@kernel/domain/events/queue";
import type { JobId } from "@kernel/domain/ids";
import { Kind, WorkingDay } from "@kernel/domain/vocabulary";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { packLayer } from "@kernel/kernel/pack";
import { Record } from "@kernel/kernel/record/Record";
import { drawQueue } from "@kernel/kernel/rules/drawQueue";
import { closeDayStep, dayClose, drawQueueStep, drawTheQueue } from "@kernel/kernel/workflows/day-close/dayClose";
import { dbLayerFor, freshDatabaseLayer, sharedServerUrl } from "@kernel/test-utils/freshDatabase";
import { stubPack } from "@kernel/test-utils/stubPack";
import { lt, sql } from "drizzle-orm";
import { Deferred, Effect, Fiber, Layer, Option } from "effect";
import { TestClock } from "effect/testing";
import {
  allDraws,
  closeDay,
  closedOf,
  closeEnv,
  closeOnly,
  decidedJob,
  decidedJobs,
  decisionOf,
  decisionPosition,
  drawsOf,
  judge,
  kindedJob,
  queueRowsOf,
  receiveJob,
  sampledWhole,
  signPromotion,
} from "./dayCloseSupport.js";

const kindA = Kind.make("special/r1");
const kindB = Kind.make("plain/r1");

layer(freshDatabaseLayer("day_close"), { timeout: 120_000 })("The day close (story 39)", (it) => {
  it.effect("REQ-162/REQ-281: a day of 50 decided jobs closes in one execution with one QueueDrawn for that day", () =>
    Effect.gen(function* () {
      const day = 10;
      yield* Effect.gen(function* () {
        yield* decidedJobs(40, { outcome: "no", level: "student", kind: kindA });
        yield* decidedJobs(10, { outcome: "yes", level: "teacher", kind: kindA });
      }).pipe(Effect.provide(closeEnv({ day })));

      yield* Effect.gen(function* () {
        const first = yield* closeDay(day);
        // A second start of the same day is the same execution: the key is the working day.
        const again = yield* closeDay(day);
        expect(again).toEqual(first);
        expect(first.executionId).toBe(yield* dayClose.executionId({ workingDay: WorkingDay.make(day), attempt: 1 }));
        const polled = yield* dayClose.poll(first.executionId);
        expect(Option.map(polled, (result) => result._tag)).toEqual(Option.some("Complete"));

        const draws = yield* drawsOf(day);
        expect(draws).toHaveLength(1);
        const [stored] = draws;
        // Default burn-in, no verdicts yet: 25% of 40 solo acceptances, and a quarter of those as the mix.
        expect(first.counts).toEqual({ items: stored?.drawn.items.length, excess: 0 });
        expect(stored?.drawn.items.filter((item) => item.stratum === "solo")).toHaveLength(10);
        expect(stored?.drawn.workingDay).toBe(day);
        expect(stored?.drawn.excess).toBe(0);
        // INV-15: the event was stamped with the Calendar's day; the payload names the day that closed.
        expect(stored?.stamped).toBe(day + 1);
        expect(stored?.stepName).toBe(drawQueueStep);
        // REQ-540: the close then marked its day closed, once, keyed per day, stamped with the Calendar's day.
        const closed = yield* closedOf(day);
        expect(closed.map(({ position, ...rest }) => rest)).toEqual([
          { executionId: `day-close@1/${day}`, stepName: closeDayStep, stamped: day + 1, attempt: 1 },
        ]);

        // The projection files the rows under the closed day, in drawn order.
        const rows = yield* queueRowsOf(day);
        expect(rows.map((row) => row.jobId)).toEqual(stored?.drawn.items.map((item) => item.jobId));
        expect(rows.map((row) => row.position)).toEqual(rows.map((_, i) => i));
        expect(yield* queueRowsOf(day + 1)).toEqual([]);
      }).pipe(Effect.provide(closeEnv({ day: day + 1, earned: [kindA] })));
    }),
  );

  it.effect("REQ-163: a rerun on a second engine build returns the recorded draw and appends nothing", () =>
    Effect.gen(function* () {
      const day = 20;
      yield* decidedJobs(8, { outcome: "no", level: "student", kind: kindA }).pipe(Effect.provide(closeEnv({ day })));
      const env = () => closeEnv({ day: day + 1, earned: [kindA], values: sampledWhole() });

      const first = yield* closeDay(day).pipe(Effect.provide(env()));
      expect(first.counts).toEqual({ items: 8, excess: 0 });
      const before = yield* drawsOf(day);

      // The jobs change between the two builds: four more acceptances are decided on the day.
      yield* decidedJobs(4, { outcome: "no", level: "student", kind: kindA }).pipe(Effect.provide(closeEnv({ day })));

      // A second build holds no stored step result, so the step body runs again against the record.
      const second = yield* closeDay(day).pipe(Effect.provide(env()));
      expect(second).toEqual(first);
      const after = yield* drawsOf(day);
      expect(after).toHaveLength(1);
      expect(after).toEqual(before);
      expect((yield* queueRowsOf(day)).map((row) => row.jobId)).toEqual(
        before[0]?.drawn.items.map((item) => item.jobId),
      );
    }),
  );

  it.effect(
    "REQ-525: the QueueDrawn holds every input the draw read; a rerun after a setting changed re-reads none",
    () =>
      Effect.gen(function* () {
        const day = 25;
        const golden = yield* Effect.gen(function* () {
          yield* decidedJobs(4, { outcome: "no", level: "student", kind: kindA });
          return (yield* decidedJob({ outcome: "no", level: "teacher", kind: kindB })).jobId;
        }).pipe(Effect.provide(closeEnv({ day })));
        const read = sampledWhole({
          queueCapacity: 77,
          mixedInPercent: 10,
          kindsBeingEarned: [kindB],
          goldenSet: [{ jobId: golden, kind: kindB, answer: "no" }],
        });

        const first = yield* closeDay(day).pipe(
          Effect.provide(closeEnv({ day: day + 1, earned: [kindA], values: read })),
        );
        const [stored] = yield* drawsOf(day);
        expect(stored?.drawn.inputs).toEqual({
          queueCapacity: 77,
          mixedInPercent: 10,
          burnIn: { steps: [], thenPercent: 100 },
          goldenSet: [{ jobId: golden, kind: kindB }],
          kindsBeingEarned: [kindB],
          earnedKinds: [kindA],
          rates: [{ kind: kindA, judgedSinceEarned: 0, percent: 100 }],
        });

        // The capacity, the mix, the burn-in and the earned kinds change after the draw; a second engine build re-runs
        // the step, which returns the recorded draw and reads none of them.
        const changed = sampledWhole({ queueCapacity: 3, mixedInPercent: 50, burnIn: { steps: [], thenPercent: 0 } });
        const second = yield* closeDay(day).pipe(
          Effect.provide(closeEnv({ day: day + 2, earned: [kindB], values: changed })),
        );
        expect(second.counts).toEqual(first.counts);
        const after = yield* drawsOf(day);
        expect(after).toHaveLength(1);
        expect(after[0]?.drawn).toEqual(stored?.drawn);
      }),
  );

  it.effect(
    "REQ-453: solo 100 and a mix of 25 over a capacity of 90 record an excess of 35",
    () =>
      Effect.gen(function* () {
        const day = 30;
        const golden = yield* Effect.gen(function* () {
          yield* decidedJobs(100, { outcome: "no", level: "student", kind: kindA });
          // The mix: 9 other-outcome, 8 teacher-decided, 8 golden, never backfilled.
          yield* decidedJobs(9, { outcome: "yes", level: "student", kind: kindA });
          yield* decidedJobs(8, { outcome: "no", level: "teacher", kind: kindB });
          return yield* Effect.forEach(Array.from({ length: 8 }), () => receiveJob("golden"));
        }).pipe(Effect.provide(closeEnv({ day })));

        const values = sampledWhole({
          queueCapacity: 90,
          mixedInPercent: 25,
          goldenSet: golden.map(({ jobId }) => ({ jobId, kind: kindB, answer: "no" })),
        });
        yield* Effect.gen(function* () {
          const { counts } = yield* closeDay(day);
          expect(counts).toEqual({ items: 125, excess: 35 });
          const [stored] = yield* drawsOf(day);
          expect(stored?.drawn.excess).toBe(35);
          const strata = new Map<string, number>();
          for (const item of stored?.drawn.items ?? []) strata.set(item.stratum, (strata.get(item.stratum) ?? 0) + 1);
          expect(Object.fromEntries(strata)).toEqual({
            solo: 100,
            "other-outcome": 9,
            "teacher-decided": 8,
            golden: 8,
          });
        }).pipe(Effect.provide(closeEnv({ day: day + 1, earned: [kindA], values })));
      }),
    30_000,
  );

  it.effect("a day with no decided job draws an empty queue, and a rule's decision is never solo", () =>
    Effect.gen(function* () {
      const day = 40;
      yield* decidedJob({ outcome: "no", kind: kindA }).pipe(Effect.provide(closeEnv({ day })));
      yield* Effect.gen(function* () {
        expect((yield* closeDay(day)).counts).toEqual({ items: 0, excess: 0 });
        expect((yield* closeDay(day + 50)).counts).toEqual({ items: 0, excess: 0 });
        expect(yield* drawsOf(day + 50)).toHaveLength(1);
        expect(yield* queueRowsOf(day + 50)).toEqual([]);
      }).pipe(Effect.provide(closeEnv({ day: day + 1, earned: [kindA], values: sampledWhole() })));
    }),
  );

  it.effect("the sampling rate counts the verdicts on the kind's jobs since the latest promotion naming it", () =>
    Effect.gen(function* () {
      const kind = Kind.make("special/r9");
      // 100% until 2 judged since the kind was earned, then 0%.
      const values = sampledWhole({ burnIn: { steps: [{ untilJudged: 2, percent: 100 }], thenPercent: 0 } });
      const env = (day: number) => closeEnv({ day, earned: [kind], values });

      yield* Effect.gen(function* () {
        // Two verdicts before the kind is earned do not count.
        for (const { jobId } of yield* decidedJobs(2, { outcome: "no", level: "teacher", kind })) yield* judge(jobId);
        yield* signPromotion([kind]);
        yield* decidedJobs(3, { outcome: "no", level: "student", kind });
      }).pipe(Effect.provide(env(100)));
      expect((yield* closeDay(100).pipe(Effect.provide(env(101)))).counts).toEqual({ items: 3, excess: 0 });

      yield* Effect.gen(function* () {
        // Two verdicts after it do: the rate falls to 0%.
        for (const { jobId } of yield* decidedJobs(2, { outcome: "no", level: "teacher", kind })) yield* judge(jobId);
        yield* decidedJobs(3, { outcome: "no", level: "student", kind });
      }).pipe(Effect.provide(env(110)));
      expect((yield* closeDay(110).pipe(Effect.provide(env(111)))).counts).toEqual({ items: 0, excess: 0 });
    }),
  );

  it.effect(
    "REQ-527/REQ-528: a late decision enters the next draw under its own day's recorded inputs and rank",
    () =>
      Effect.gen(function* () {
        const day = 200;
        const halfOf = (queueCapacity: number) =>
          sampledWhole({ burnIn: { steps: [], thenPercent: 50 }, queueCapacity });
        yield* decidedJobs(4, { outcome: "no", level: "student", kind: kindA }).pipe(Effect.provide(closeEnv({ day })));
        yield* closeDay(day).pipe(Effect.provide(closeEnv({ day: day + 1, earned: [kindA], values: halfOf(40) })));
        const before = yield* drawsOf(day);
        expect(before[0]?.drawn.items).toHaveLength(2);

        // Six decisions of the drawn day commit after its draw read the record.
        const late = yield* decidedJobs(6, { outcome: "no", level: "student", kind: kindA }).pipe(
          Effect.provide(closeEnv({ day })),
        );
        // The next day's inputs differ: rate 0 and a capacity of 5. Under them nothing would be drawn.
        const nothing = sampledWhole({ burnIn: { steps: [], thenPercent: 0 }, queueCapacity: 5 });
        yield* closeDay(day + 1).pipe(Effect.provide(closeEnv({ day: day + 2, earned: [kindA], values: nothing })));

        const [next] = yield* drawsOf(day + 1);
        expect(next?.drawn.inputs.rates).toEqual([{ kind: kindA, judgedSinceEarned: 0, percent: 0 }]);
        const expected = drawQueue(stubPack, {
          workingDay: WorkingDay.make(day),
          jobs: late.map(({ jobId }) => ({ jobId, outcome: "no", level: "student" as const, kind: kindA })),
          rates: new Map([[kindA, 50]]),
          queueCapacity: 38,
          mixedInPercent: 0,
          kindsBeingEarned: [],
          goldenSet: [],
        });
        expect(expected.items).toHaveLength(3);
        expect(next?.drawn.items).toEqual(expected.items);
        // The late items' queue rows are filed under the day that drew them (INV-15); the drawn day is unchanged.
        expect((yield* queueRowsOf(day + 1)).map((row) => row.jobId)).toEqual(expected.items.map((i) => i.jobId));
        expect(yield* drawsOf(day)).toEqual(before);

        // REQ-527: each draw records the position of the last event it read, the one before its own.
        for (const { drawn, position } of yield* allDraws) {
          if (drawn.workingDay !== day && drawn.workingDay !== day + 1) continue;
          const db = yield* Db;
          const [last] = yield* db
            .select({ position: sql<number>`max(${events.position})` })
            .from(events)
            .where(lt(events.position, position));
          expect(drawn.recordPosition).toBe(Number(last?.position));
        }
      }),
    30_000,
  );

  it.effect("REQ-528: a later day's decision before the read is drawn by its own day, and once", () =>
    Effect.gen(function* () {
      const day = 210;
      const earlyA = yield* decidedJobs(2, { outcome: "no", level: "student", kind: kindA }).pipe(
        Effect.provide(closeEnv({ day })),
      );
      const [later] = yield* decidedJobs(1, { outcome: "no", level: "student", kind: kindA }).pipe(
        Effect.provide(closeEnv({ day: day + 1 })),
      );
      const [lateA] = yield* decidedJobs(1, { outcome: "no", level: "student", kind: kindA }).pipe(
        Effect.provide(closeEnv({ day })),
      );
      const env = (on: number) => closeEnv({ day: on, earned: [kindA], values: sampledWhole() });
      yield* closeDay(day).pipe(Effect.provide(env(day + 1)));
      const [own] = yield* drawsOf(day);
      const ids = (drawn: QueueDrawn | undefined) => new Set(drawn?.items.map((item) => item.jobId));
      expect(ids(own?.drawn)).toEqual(new Set(earlyA.map(({ jobId }) => jobId)));
      expect(own?.drawn.recordPosition).toBeLessThan(yield* decisionPosition(later?.jobId as JobId));

      yield* closeDay(day + 1).pipe(Effect.provide(env(day + 2)));
      const [next] = yield* drawsOf(day + 1);
      expect(ids(next?.drawn)).toEqual(new Set([later?.jobId, lateA?.jobId]));
      const everyItem = (yield* allDraws).flatMap(({ drawn }) => drawn.items.map((item) => item.jobId));
      for (const jobId of [...earlyA.map((j) => j.jobId), later?.jobId, lateA?.jobId]) {
        expect(everyItem.filter((id) => id === jobId)).toHaveLength(1);
      }
    }),
  );

  it.effect("REQ-528: a decision its day's draw considered and did not sample is never drawn later", () =>
    Effect.gen(function* () {
      const day = 220;
      const considered = yield* decidedJobs(3, { outcome: "no", level: "student", kind: kindA }).pipe(
        Effect.provide(closeEnv({ day })),
      );
      const none = sampledWhole({ burnIn: { steps: [], thenPercent: 0 } });
      yield* closeDay(day).pipe(Effect.provide(closeEnv({ day: day + 1, earned: [kindA], values: none })));
      expect((yield* drawsOf(day))[0]?.drawn.items).toEqual([]);
      yield* closeDay(day + 1).pipe(
        Effect.provide(closeEnv({ day: day + 2, earned: [kindA], values: sampledWhole() })),
      );
      const everyItem = new Set((yield* allDraws).flatMap(({ drawn }) => drawn.items.map((item) => item.jobId)));
      for (const { jobId } of considered) expect(everyItem.has(jobId)).toBe(false);
    }),
  );

  it.effect(
    "the draw of a day of 300 decisions holds the record's lock well under 2 s",
    () =>
      Effect.gen(function* () {
        const day = 250;
        const env = () => closeEnv({ day: day + 1, earned: [kindA], values: sampledWhole({ queueCapacity: 300 }) });
        yield* closeDay(day - 1).pipe(Effect.provide(env()));
        yield* decidedJobs(300, { outcome: "no", level: "student", kind: kindA }).pipe(
          Effect.provide(closeEnv({ day })),
        );
        yield* Effect.gen(function* () {
          const workingDay = WorkingDay.make(day);
          // The step's whole body: the lock is held for a part of it, so this bounds the lock's duration.
          const started = performance.now();
          const counts = yield* drawTheQueue(workingDay);
          const elapsed = performance.now() - started;
          console.log(`day-close lock bound: ${elapsed.toFixed(1)} ms for 300 decisions`);
          expect(counts).toEqual({ items: 300, excess: 0 });
          expect(elapsed).toBeLessThan(2_000);
          // The workflow then finds the recorded draw.
          expect((yield* closeOnly(day)).counts).toEqual(counts);
        }).pipe(Effect.provide(env()));
      }),
    30_000,
  );

  it.effect("REQ-528: an append open while the draw runs makes the draw wait, and its decision is drawn once", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const day = 260;
        const env = () => closeEnv({ day: day + 1, earned: [kindA], values: sampledWhole() });
        yield* closeDay(day - 1).pipe(Effect.provide(env()));
        const { jobId } = yield* kindedJob({ label: "held", kind: kindA }).pipe(Effect.provide(closeEnv({ day })));

        // A second pool on the same database: one connection holds the append open, one observes the locks.
        const db = yield* Db;
        const [current] = yield* db.select({ name: sql<string>`current_database()` }).from(sql`(select 1) as one`);
        const url = new URL(sharedServerUrl());
        url.pathname = `/${current?.name}`;
        const second = yield* Layer.build(
          Record.layer.pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                Calendar.fixed(WorkingDay.make(day), { mode: "simulation", anchorDate: "2026-12-07" }),
                packLayer(stubPack),
              ),
            ),
            Layer.provideMerge(dbLayerFor(url.toString(), 2)),
          ),
        );
        const onSecond = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provideContext(effect, second);

        const appended = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const holder = yield* Effect.forkChild(
          onSecond(
            Effect.gen(function* () {
              const db2 = yield* Db;
              const record = yield* Record;
              yield* db2.transaction(() =>
                Effect.gen(function* () {
                  yield* record.append({ event: decisionOf(jobId, { outcome: "no", level: "student" }) });
                  yield* Deferred.succeed(appended, undefined);
                  yield* Deferred.await(release);
                }),
              );
            }),
          ),
        );
        yield* Deferred.await(appended);

        const draw = yield* Effect.forkChild(closeOnly(day).pipe(Effect.provide(env())));
        const waiting = onSecond(
          Effect.gen(function* () {
            const db2 = yield* Db;
            const rows = yield* db2.execute<{ n: number }>(
              sql`select count(*)::int as n from pg_locks l join pg_class c on c.oid = l.relation
                  where c.relname = 'events' and not l.granted
                  and l.database = (select oid from pg_database where datname = current_database())`,
            );
            return Number(rows.rows[0]?.n ?? 0) > 0;
          }),
        );
        // The other connection's lock wait has no event to await: read pg_locks until the draw waits, with no cap of
        // its own (the test's timeout is the only bound), so a slow machine waits longer instead of failing.
        while (!(yield* waiting)) yield* TestClock.withLive(Effect.sleep("10 millis"));
        expect(yield* onSecond(drawsOf(day))).toEqual([]);

        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(holder);
        yield* Fiber.join(draw);

        const [drawn] = yield* drawsOf(day);
        expect(drawn?.drawn.items.map((item) => item.jobId)).toEqual([jobId]);
        expect(drawn?.drawn.recordPosition).toBeGreaterThanOrEqual(yield* decisionPosition(jobId));
        const everyItem = (yield* allDraws).flatMap(({ drawn }) => drawn.items.map((item) => item.jobId));
        expect(everyItem.filter((id) => id === jobId)).toHaveLength(1);
      }),
    ),
  );

  it.effect(
    "REQ-528: a late day's capacity left is shared by its successive late batches, never handed out twice",
    () =>
      Effect.gen(function* () {
        const day = 290;
        // Day 290 earns kind B with a capacity of 3: its own draw takes its one candidate and leaves 2.
        yield* decidedJobs(1, { outcome: "no", level: "teacher", kind: kindB }).pipe(Effect.provide(closeEnv({ day })));
        const earning = sampledWhole({ queueCapacity: 3, kindsBeingEarned: [kindB] });
        yield* closeDay(day).pipe(Effect.provide(closeEnv({ day: day + 1, values: earning })));
        expect((yield* drawsOf(day))[0]?.drawn.items.map((item) => item.stratum)).toEqual(["being-earned"]);

        // A first late batch of three: the next draw takes the 2 places left.
        yield* decidedJobs(3, { outcome: "no", level: "teacher", kind: kindB }).pipe(Effect.provide(closeEnv({ day })));
        yield* closeDay(day + 1).pipe(Effect.provide(closeEnv({ day: day + 2, values: earning })));
        expect((yield* drawsOf(day + 1))[0]?.drawn.items.map((item) => item.stratum)).toEqual([
          "being-earned",
          "being-earned",
        ]);

        // A second late batch of two: no place is left, so the draw after takes none.
        yield* decidedJobs(2, { outcome: "no", level: "teacher", kind: kindB }).pipe(Effect.provide(closeEnv({ day })));
        yield* closeDay(day + 2).pipe(Effect.provide(closeEnv({ day: day + 3, values: earning })));
        expect((yield* drawsOf(day + 2))[0]?.drawn.items).toEqual([]);
      }),
  );
});

layer(freshDatabaseLayer("day_close_live"), { timeout: 120_000 })("The day close in live mode (story 93)", (it) => {
  it.effect("a decision stamped day 0 of a live database is never drawn, and day 1 still draws", () =>
    Effect.gen(function* () {
      const live = (day: number) => closeEnv({ day, mode: "live", earned: [kindA], values: sampledWhole() });
      const [early] = yield* decidedJobs(1, { outcome: "no", level: "student", kind: kindA }).pipe(
        Effect.provide(live(0)),
      );
      const [first] = yield* decidedJobs(1, { outcome: "no", level: "student", kind: kindA }).pipe(
        Effect.provide(live(1)),
      );
      const { counts } = yield* closeOnly(1).pipe(Effect.provide(live(2)));
      expect(counts).toEqual({ items: 1, excess: 0 });
      expect((yield* drawsOf(1))[0]?.drawn.items.map((item) => item.jobId)).toEqual([first?.jobId]);
      expect(early?.jobId).not.toBe(first?.jobId);
    }),
  );
});
