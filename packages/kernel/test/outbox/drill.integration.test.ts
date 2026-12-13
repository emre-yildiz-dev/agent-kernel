/**
 * The `drill` export against a fresh database (story 54, REQ-211): decisions with priced calls, verdicts, a signed
 * promotion and a demotion over several working days, appended through Record with a Calendar the test turns; the kind
 * filter; params that do not decode; and the query count at two data sizes, with and without `toDay`. The export is
 * read through `Outbox.export("drill", …)` over a `Db` whose Drizzle logger counts every query.
 */
import { assert, describe, expect, it } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { operatorChanges } from "@kernel/db/schema/settings";
import type { Principal } from "@kernel/domain/api/session";
import { BundleVersionId, CallId, type JobId, PriceListVersionId, UserId } from "@kernel/domain/ids";
import { DrillExport } from "@kernel/domain/messages/out/exports/drill";
import { Kind, WorkingDay } from "@kernel/domain/vocabulary";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Outbox } from "@kernel/kernel/outbox/Outbox";
import { packLayer } from "@kernel/kernel/pack";
import type { PackEvent } from "@kernel/kernel/record/projection";
import { Record } from "@kernel/kernel/record/Record";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { stubPack } from "@kernel/test-utils/stubPack";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import { DateTime, Effect, Layer, Schema } from "effect";
import { decidedJob, decisionOf, judge, kindedJob } from "../workflows/dayCloseSupport.js";

const uuid7 = (): string => Bun.randomUUIDv7();
const operator: Principal = { userId: UserId.make(uuid7()), role: "operator" };
const A = Kind.make("books/a");
const B = Kind.make("books/b");
const PRICES = PriceListVersionId.make(uuid7());
const counted = (value: number) => ({ value, label: "counted" });

/** An event's fields, as the test writes them. */
type Fields = { readonly [key: string]: unknown };

/** The working day every append is stamped with: the test turns it. */
const today = { day: 1 };
const calendar = Layer.succeed(
  Calendar,
  Calendar.of({
    workingDay: Effect.sync(() => WorkingDay.make(today.day)),
    now: DateTime.now,
    databaseMode: Effect.die("no database mode in this test"),
  }),
);
const records = Record.layer.pipe(Layer.provideMerge(Layer.mergeAll(calendar, packLayer(stubPack))));
const env = Outbox.layer.pipe(Layer.provideMerge(records));

/** A `Db` over the test's `PgClient` whose Drizzle logger counts every query it runs. */
const countingDb = (counter: { n: number }) =>
  Layer.effect(
    Db,
    PgDrizzle.make().pipe(
      Effect.provide(
        Layer.merge(
          PgDrizzle.DefaultServices,
          PgDrizzle.EffectLogger.layerFromDrizzle({
            logQuery: () => {
              counter.n += 1;
            },
          }),
        ),
      ),
    ),
  );

/**
 * Reads the export through an Outbox over a counting `Db`; checks it encodes (INV-9). `Layer.fresh`: the test already
 * holds an Outbox built from the same layer value, which a plain provide would reuse, over the uncounted `Db`.
 */
const readDrill = (params?: unknown) =>
  Effect.gen(function* () {
    const counter = { n: 0 };
    const value = yield* Effect.gen(function* () {
      return yield* (yield* Outbox).export("drill", operator, params);
    }).pipe(Effect.provide(Layer.fresh(Outbox.layer).pipe(Layer.provide(countingDb(counter)), Layer.provide(records))));
    assert.doesNotThrow(() => Schema.encodeUnknownSync(DrillExport)(value));
    return { value, queries: counter.n };
  });

const tagOf = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) => error._tag);

/** Runs a test body on a database of its own, with the test's services over it. */
const fresh =
  (label: string) =>
  <A, E, R>(self: Effect.Effect<A, E, R>) =>
    self.pipe(Effect.provide(env), Effect.provide(freshDatabaseLayer(label)));

const append = (
  event: Fields,
  a: { readonly jobId?: JobId; readonly key?: { executionId: string; stepName: string } } = {},
) =>
  Effect.gen(function* () {
    return yield* (yield* Record).append({ event: event as PackEvent, ...a });
  });

/** A job of `kind` decided today as the stub's acceptance, by a student run whose one live call cost `microUsd`. */
const pricedDecision = (kind: Kind, microUsd: number) =>
  Effect.gen(function* () {
    const { jobId } = yield* kindedJob({ label: "drill", kind });
    const callId = CallId.make(uuid7());
    yield* append(
      {
        _tag: "ModelCallStarted",
        callId,
        subject: { _tag: "Job", jobId },
        step: "decide/student",
        purpose: "live",
        model: { provider: "scripted", modelId: "scripted-model" },
        scoring: false,
      },
      { jobId },
    );
    yield* append(
      {
        _tag: "ModelCallMetered",
        callId,
        purpose: "live",
        cost: { microUsd, label: "converted", priceListVersionId: PRICES },
        providerReported: true,
      },
      { jobId },
    );
    yield* append(decisionOf(jobId, { outcome: "no", level: "student" }) as unknown as Fields);
    return jobId;
  });

const signed = (version: string, kinds: ReadonlyArray<Kind>) =>
  append({
    _tag: "PromotionSigned",
    promotionId: uuid7(),
    bundleVersionId: version,
    kinds,
    reviewId: uuid7(),
    signer: uuid7(),
  });

/** A demotion appended by the close of `closedDay`, on today's stamp. */
const demoted = (kind: Kind, version: string, closedDay: number) =>
  append(
    { _tag: "KindDemoted", kind, bundleVersionId: version, windowDays: 5, countedErrors: 3, judged: 60 },
    { key: { executionId: `day-close@1/${closedDay}`, stepName: `evaluate-alarm/${kind}` } },
  );

/** The `DayClosed` of `day`'s close, on today's stamp (a later day): its day is the payload's. */
const closed = (day: number, attempt: number) => append({ _tag: "DayClosed", workingDay: day, attempt });

describe("The drill export (story 54)", { timeout: 120_000 }, () => {
  it.effect(
    "REQ-211: decisions, verdicts and a demotion over several days: one row per working day with its figures",
    () =>
      Effect.gen(function* () {
        const version = BundleVersionId.make(uuid7());
        today.day = 1;
        yield* signed(version, [A]);
        const a1 = yield* pricedDecision(A, 100);
        const a2 = yield* pricedDecision(A, 51);
        const b1 = yield* pricedDecision(B, 10);
        // A rejection, judged: in the judged pool, and no judged acceptance (as the evals export counts).
        const { jobId: rejected } = yield* decidedJob({ outcome: "yes", level: "student", kind: B });
        today.day = 2;
        yield* judge(a1, "no");
        yield* judge(a2, "yes");
        yield* judge(b1, "yes");
        yield* judge(rejected, "yes");
        today.day = 3;
        yield* demoted(A, version, 2);
        // REQ-559: day 2's close, stamped on day 3, carries its attempt to day 2's row; day 1 was never closed.
        yield* closed(2, 1);
        // Story 56, REQ-566: a2's walk chose its level under `version`; finance's verdict reversed its decision on day 2.
        today.day = 2;
        yield* append(
          {
            _tag: "LevelChosen",
            jobId: a2,
            level: "student",
            earned: true,
            triggers: [],
            shadow: false,
            bundleVersionId: version,
          },
          { jobId: a2 },
        );
        yield* append({ _tag: "DecisionReversed", jobId: a2, issued: "no", judged: "yes" }, { jobId: a2 });
        today.day = 3;
        // Story 56, REQ-567: one change waits for a second operator; one was applied at once. Only the first counts.
        const db = yield* Db;
        yield* db.insert(operatorChanges).values([
          {
            id: uuid7(),
            setting: "intakeThreshold",
            value: 0.5,
            proposer: `user:${operator.userId}`,
            why: "looser",
            loosens: true,
            workingDay: 3,
          },
          {
            id: uuid7(),
            setting: "intakeThreshold",
            value: 0.95,
            proposer: `user:${operator.userId}`,
            why: "tighter",
            loosens: false,
            workingDay: 3,
            appliedAt: new Date(),
          },
        ]);

        const { value } = yield* readDrill();
        expect(value.rows).toEqual([
          {
            workingDay: 0,
            judged: counted(0),
            countedErrors: counted(0),
            alarm: false,
            demoted: [],
            decisions: counted(0),
          },
          {
            workingDay: 1,
            // (100 + 51 + 10) / 3, rounded.
            energyPerDecision: { microUsd: 54, label: "converted", priceListVersionId: PRICES },
            judged: counted(0),
            countedErrors: counted(0),
            alarm: false,
            demoted: [],
            bundleVersionId: version,
            // Story 56: four decisions issued, the unpriced rejection included; the totals start on the signing day.
            decisions: counted(4),
            sinceSigning: { judged: counted(0), countedErrors: counted(0) },
          },
          {
            workingDay: 2,
            judged: counted(3),
            countedErrors: counted(2),
            alarm: true,
            demoted: [A],
            bundleVersionId: version,
            closeAttempt: { value: 1, label: "counted" },
            decisions: counted(0),
            sinceSigning: { judged: counted(3), countedErrors: counted(2) },
          },
          {
            workingDay: 3,
            judged: counted(0),
            countedErrors: counted(0),
            alarm: false,
            demoted: [],
            bundleVersionId: version,
            decisions: counted(0),
            sinceSigning: { judged: counted(3), countedErrors: counted(2) },
          },
        ]);
        expect(value.overturned).toEqual([{ jobId: a2, workingDay: 2, bundleVersionId: version }]);
        expect(value.secondOperatorChanges).toEqual(counted(1));

        // The kind filter narrows the sample and the demotions; the energy stays for every kind.
        const onlyB = (yield* readDrill({ fromDay: 1, toDay: 2, kind: B })).value.rows;
        expect(onlyB.map((row) => [row.workingDay, row.judged.value, row.countedErrors.value, row.demoted])).toEqual([
          [1, 0, 0, []],
          [2, 1, 1, []],
        ]);
        expect(onlyB[0]?.energyPerDecision?.microUsd).toBe(54);
        // Story 56: the decisions and the overturned jobs narrow to the kind too.
        const narrowed = (yield* readDrill({ fromDay: 1, toDay: 2, kind: B })).value;
        expect(narrowed.rows[0]?.decisions).toEqual(counted(2));
        expect(narrowed.overturned).toEqual([]);
      }).pipe(fresh("drill_story")),
  );

  it.effect("params that do not decode are NotVisible; an empty record or an empty range has no rows", () =>
    Effect.gen(function* () {
      const outbox = yield* Outbox;
      expect(yield* tagOf(outbox.export("drill", operator, { fromDay: "one" }))).toBe("NotVisible");
      expect(yield* tagOf(outbox.export("drill", operator, { kind: 7 }))).toBe("NotVisible");
      const emptyRecord = yield* readDrill({ toDay: 5 });
      expect(emptyRecord.value.rows).toEqual([]);
      expect(emptyRecord.queries).toBe(1);
      expect((yield* readDrill({ fromDay: 3, toDay: 2 })).value.rows).toEqual([]);
    }).pipe(fresh("drill_params")),
  );

  it.effect(
    "a read issues seven queries (four before story 56), with or without toDay, on a short and a long drill; toDay is clamped",
    () =>
      Effect.gen(function* () {
        const version = uuid7();
        today.day = 1;
        yield* signed(version, [A]);
        const first = yield* pricedDecision(A, 10);
        yield* judge(first, "yes");
        const short = yield* readDrill();
        expect(short.value.rows).toHaveLength(2);
        expect(short.queries).toBe(7);
        expect((yield* readDrill({ toDay: 1 })).queries).toBe(7);
        // A toDay far past the record reads up to the last recorded day only.
        const far = yield* readDrill({ toDay: 100_000_000 });
        expect(far.value.rows).toHaveLength(2);
        expect(far.queries).toBe(7);
        // A fromDay past the last recorded day: an empty range, read with lastRecordedDay only.
        const past = yield* readDrill({ fromDay: 5 });
        expect(past.value.rows).toEqual([]);
        expect(past.queries).toBe(1);

        for (let day = 2; day <= 8; day++) {
          today.day = day;
          for (const kind of [A, B, Kind.make(`books/${day}`)]) {
            const jobId = yield* pricedDecision(kind, day * 10);
            yield* judge(jobId, day % 2 === 0 ? "yes" : "no");
          }
          if (day % 3 === 0) yield* demoted(A, version, day - 1);
          yield* closed(day - 1, 1);
        }
        const long = yield* readDrill();
        expect(long.value.rows).toHaveLength(9);
        // REQ-559: the closes are read in the same query: still seven, and every closed day carries its attempt.
        expect(long.queries).toBe(7);
        expect(long.value.rows.map((row) => row.closeAttempt?.value)).toEqual([
          undefined,
          1,
          1,
          1,
          1,
          1,
          1,
          1,
          undefined,
        ]);
        expect((yield* readDrill({ fromDay: 2, toDay: 8, kind: A })).queries).toBe(7);
      }).pipe(fresh("drill_queries")),
  );
});
