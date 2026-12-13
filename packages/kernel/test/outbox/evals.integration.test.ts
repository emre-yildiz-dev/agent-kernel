/**
 * The `evals` export against a fresh database (story 54): one case per row of the plan's matrix (REQ-209, REQ-210,
 * REQ-402, REQ-520, REQ-544, REQ-551), the roles (INV-16), the params, and the query count at two data sizes. Jobs are
 * appended through Record as the walk would, with a Calendar the test turns; the 437 receipts of REQ-402 and the large
 * data size are written straight to the record and its projections, as a rebuild would leave them. The export is read
 * through `Outbox.export("evals", …)` over a `Db` whose Drizzle logger counts every query.
 */
import { assert, describe, expect, it } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { jobs, judgedPool } from "@kernel/db/schema/projection";
import { events } from "@kernel/db/schema/record";
import type { Principal } from "@kernel/domain/api/session";
import { BundleVersionId, type JobId, PromotionId, UserId } from "@kernel/domain/ids";
import { EvalsExport } from "@kernel/domain/messages/out/exports/evals";
import { Kind, type Role, WorkingDay } from "@kernel/domain/vocabulary";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Outbox } from "@kernel/kernel/outbox/Outbox";
import { packLayer } from "@kernel/kernel/pack";
import type { PackEvent } from "@kernel/kernel/record/projection";
import { Record } from "@kernel/kernel/record/Record";
import { clopperPearsonUpper } from "@kernel/kernel/rules/stats";
import { OperatorChanges } from "@kernel/kernel/settings/OperatorChanges";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { stubPack } from "@kernel/test-utils/stubPack";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import { DateTime, Effect, Layer, Schema } from "effect";
import { decidedJob, judge } from "../workflows/dayCloseSupport.js";

const uuid7 = (): string => Bun.randomUUIDv7();
const principalOf = (role: Role): Principal => ({ userId: UserId.make(uuid7()), role });
const operator = principalOf("operator");
const A = Kind.make("books/a");
const B = Kind.make("books/b");
const counted = (value: number) => ({ value, label: "counted" });

/** An event's or a gate entry's fields, as the test writes them. */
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
/** Record, the operator-change store and the Outbox over the test's `Db`. */
const env = Layer.mergeAll(Outbox.layer, OperatorChanges.layer).pipe(Layer.provideMerge(records));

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
const readEvals = (params?: unknown, principal: Principal = operator) =>
  Effect.gen(function* () {
    const counter = { n: 0 };
    const value = yield* Effect.gen(function* () {
      return yield* (yield* Outbox).export("evals", principal, params);
    }).pipe(Effect.provide(Layer.fresh(Outbox.layer).pipe(Layer.provide(countingDb(counter)), Layer.provide(records))));
    assert.doesNotThrow(() => Schema.encodeUnknownSync(EvalsExport)(value));
    return { value, queries: counter.n };
  });

const tagOf = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) => error._tag);

/** Runs a test body on a database of its own, with the test's services over it. */
const fresh =
  (label: string) =>
  <A, E, R>(self: Effect.Effect<A, E, R>) =>
    self.pipe(Effect.provide(env), Effect.provide(freshDatabaseLayer(label)));

const append = (event: Fields, key?: { readonly executionId: string; readonly stepName: string }) =>
  Effect.gen(function* () {
    return yield* (yield* Record).append({ event: event as PackEvent, ...(key === undefined ? {} : { key }) });
  });

/** A job decided at the student level by `version` (its `LevelChosen`) as the stub's acceptance, then judged. */
const judgedAcceptance = (a: { readonly kind: Kind; readonly version: string; readonly verdict: "yes" | "no" }) =>
  Effect.gen(function* () {
    const { jobId } = yield* decidedJob({ outcome: "no", level: "student", kind: a.kind });
    yield* append({
      _tag: "LevelChosen",
      jobId,
      level: "student",
      earned: false,
      triggers: [],
      shadow: false,
      bundleVersionId: a.version,
    });
    yield* judge(jobId, a.verdict);
    return jobId;
  });

const gateEntry = (kind: Kind, over: Fields = {}) => ({
  kind,
  countedErrors: 0,
  passed: false,
  notEnoughEvidence: true,
  misassignedGolden: 0,
  ...over,
});

const requestPromotion = (version: string) =>
  Effect.gen(function* () {
    const promotionId = PromotionId.make(uuid7());
    yield* append({ _tag: "PromotionRequested", promotionId, bundleVersionId: version, by: operator.userId });
    return promotionId;
  });

const finalGate = (promotionId: string, kinds: ReadonlyArray<ReturnType<typeof gateEntry>>) =>
  append(
    { _tag: "GateComputed", promotionId, missingResults: 0, kinds },
    { executionId: `promotion@1/${promotionId}`, stepName: "gate/final" },
  );

const chunks = <T>(all: ReadonlyArray<T>, size = 200) =>
  Array.from({ length: Math.ceil(all.length / size) }, (_, i) => all.slice(i * size, (i + 1) * size));

/**
 * `count` judged acceptances of `kind` decided under `version`, written straight to the record (`LevelChosen`,
 * `VerdictReceived`) and to the jobs and judged-pool projections; the first `wrong` of them are counted errors.
 */
const seedJudged = (a: {
  readonly kind: Kind;
  readonly version: string;
  readonly count: number;
  readonly wrong?: number;
  readonly day?: number;
}) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const day = a.day ?? today.day;
    const ids = Array.from({ length: a.count }, () => uuid7());
    for (const chunk of chunks(ids.map((jobId, i) => ({ jobId, wrong: i < (a.wrong ?? 0) })))) {
      yield* db.insert(events).values(
        chunk.flatMap(({ jobId, wrong }) => [
          {
            id: uuid7(),
            type: "LevelChosen",
            jobId,
            workingDay: day,
            recordedAt: new Date(),
            payload: {
              _tag: "LevelChosen",
              jobId,
              level: "student",
              earned: true,
              triggers: [],
              shadow: false,
              bundleVersionId: a.version,
            },
          },
          {
            id: uuid7(),
            type: "VerdictReceived",
            jobId,
            workingDay: day,
            recordedAt: new Date(),
            payload: {
              _tag: "VerdictReceived",
              jobId,
              judge: uuid7(),
              verdict: wrong ? "yes" : "no",
              form: { note: "" },
            },
          },
        ]),
      );
      yield* db.insert(jobs).values(
        chunk.map(({ jobId }) => ({
          jobId,
          submitterId: uuid7(),
          imageId: `image-${jobId}`,
          receivedDay: day,
          status: "decided",
          kind: a.kind,
          level: "student",
          decision: "no",
          decidedDay: day,
          lastPosition: 0,
        })),
      );
      yield* db.insert(judgedPool).values(
        chunk.map(({ jobId, wrong }) => ({
          jobId,
          kind: a.kind,
          verdict: wrong ? "yes" : "no",
          outcome: wrong ? "counted-error" : "agree",
          judgedDay: day,
        })),
      );
    }
    return ids;
  });

const rowOf = (value: EvalsExport, version: string, kind: Kind) =>
  value.rows.find((row) => row.bundleVersionId === version && row.kind === kind);

describe("The evals export (story 54)", { timeout: 120_000 }, () => {
  it.effect(
    "REQ-209: after a signed promotion and a demotion: the signer on the version's rows, the alarm on the demoted kind",
    () =>
      Effect.gen(function* () {
        today.day = 1;
        const version = BundleVersionId.make(uuid7());
        const signer = UserId.make(uuid7());
        const pooled = [
          yield* judgedAcceptance({ kind: A, version, verdict: "no" }),
          yield* judgedAcceptance({ kind: A, version, verdict: "no" }),
          yield* judgedAcceptance({ kind: A, version, verdict: "yes" }),
          yield* judgedAcceptance({ kind: B, version, verdict: "no" }),
        ];
        today.day = 2;
        const promotionId = yield* requestPromotion(version);
        // Two replays of the promotion, one of a distillation (left out).
        for (const jobId of pooled.slice(0, 2)) {
          yield* append({ _tag: "ReplayEnded", promotionId, jobId, bundleVersionId: version, result: "no" });
        }
        yield* append({
          _tag: "ReplayEnded",
          distillationId: uuid7(),
          jobId: pooled[2],
          bundleVersionId: version,
          result: "no",
        });
        yield* finalGate(promotionId, [
          gateEntry(A, { look: 437, passed: true, notEnoughEvidence: false }),
          gateEntry(B, { look: 437, passed: true, notEnoughEvidence: false }),
        ]);
        yield* append({
          _tag: "PromotionSigned",
          promotionId,
          bundleVersionId: version,
          kinds: [A, B],
          reviewId: uuid7(),
          signer,
        });
        today.day = 6;
        yield* append(
          { _tag: "KindDemoted", kind: A, bundleVersionId: version, windowDays: 5, countedErrors: 3, judged: 60 },
          { executionId: "day-close@1/5", stepName: `evaluate-alarm/${A}` },
        );

        const { value } = yield* readEvals();
        const a = rowOf(value, version, A);
        const b = rowOf(value, version, B);
        expect(a).toEqual({
          bundleVersionId: version,
          kind: A,
          judged: counted(3),
          countedErrors: counted(1),
          replayed: counted(2),
          look: counted(437),
          signer,
          earned: false,
          alarm: true,
          upperBound: { value: clopperPearsonUpper(1, 3, 0.95), label: "estimated" },
          gate: { countedErrors: counted(0), passed: true, notEnoughEvidence: false, misassignedGolden: counted(0) },
        });
        expect(b?.signer).toBe(signer);
        expect(b?.earned).toBe(true);
        expect(b?.alarm).toBe(false);
        expect(value.promotions).toEqual([{ promotionId, bundleVersionId: version, state: "signed", kinds: [A, B] }]);
        expect(value.history).toEqual([
          { workingDay: 2, kind: A, change: "signed", bundleVersionId: version, by: signer },
          { workingDay: 2, kind: B, change: "signed", bundleVersionId: version, by: signer },
          { workingDay: 5, kind: A, change: "demoted", bundleVersionId: version },
        ]);
      }).pipe(fresh("evals_signed")),
  );

  it.effect("REQ-210: a recorded override is in the history with who and why", () =>
    Effect.gen(function* () {
      today.day = 4;
      const by = UserId.make(uuid7());
      yield* append({ _tag: "KindOverridden", kind: A, earned: false, by, reason: "finance saw a pattern" });
      const { value } = yield* readEvals();
      expect(value.history).toEqual([
        { workingDay: 4, kind: A, change: "overridden", by, reason: "finance saw a pattern", earned: false },
      ]);
    }).pipe(fresh("evals_override")),
  );

  it.effect("REQ-402: 437 judged acceptances with none reversed: the upper bound near 0.00683, estimated", () =>
    Effect.gen(function* () {
      today.day = 3;
      const version = uuid7();
      yield* seedJudged({ kind: A, version, count: 437 });
      const { value } = yield* readEvals();
      const row = rowOf(value, version, A);
      expect(row?.judged).toEqual(counted(437));
      expect(row?.countedErrors).toEqual(counted(0));
      expect(row?.upperBound.label).toBe("estimated");
      expect(row?.upperBound.value).toBeCloseTo(0.00683, 5);
    }).pipe(fresh("evals_bound")),
  );

  it.effect("REQ-520: six golden jobs judged on a day, one against its answer: judged 6, agree 5, counted", () =>
    Effect.gen(function* () {
      today.day = 2;
      const goldenJobs: Array<JobId> = [];
      for (let i = 0; i < 6; i++) {
        // The fifth is derived as kind B, while its known kind is A.
        const { jobId } = yield* decidedJob({ outcome: "no", level: "teacher", kind: i === 4 ? B : A });
        goldenJobs.push(jobId);
      }
      const proposed = yield* (yield* OperatorChanges).proposeAndApply({
        setting: "goldenSet",
        value: goldenJobs.map((jobId) => ({ jobId, kind: A, answer: "no" })),
        who: operator.userId,
        why: "the golden set",
      });
      expect(proposed.loosens).toBe(false);
      today.day = 3;
      for (const [i, jobId] of goldenJobs.entries()) yield* judge(jobId, i === 5 ? "yes" : "no");
      const { value } = yield* readEvals();
      expect(value.golden).toEqual([{ workingDay: 3, judged: counted(6), agree: counted(5), otherKind: counted(1) }]);
    }).pipe(fresh("evals_golden")),
  );

  it.effect("REQ-544: the gate's misassigned golden count for a kind is on the version's row, counted", () =>
    Effect.gen(function* () {
      today.day = 2;
      const version = uuid7();
      const promotionId = yield* requestPromotion(version);
      yield* append(
        {
          _tag: "GateComputed",
          promotionId,
          missingResults: 0,
          kinds: [gateEntry(A, { misassignedGolden: 2 })],
        },
        { executionId: `promotion@1/${promotionId}`, stepName: "batch/0/gate" },
      );
      const { value } = yield* readEvals();
      expect(rowOf(value, version, A)?.gate?.misassignedGolden).toEqual(counted(2));
      expect(value.promotions).toEqual([{ promotionId, bundleVersionId: version, state: "replaying", kinds: [] }]);
    }).pipe(fresh("evals_misassigned")),
  );

  it.effect(
    "REQ-551: a final gate, neither signed nor refused: the promotion's id, version, state and passed kinds",
    () =>
      Effect.gen(function* () {
        today.day = 2;
        const version = uuid7();
        const promotionId = yield* requestPromotion(version);
        yield* finalGate(promotionId, [
          gateEntry(A, { look: 636, passed: true, notEnoughEvidence: false, countedErrors: 1 }),
          gateEntry(B),
        ]);
        const { value } = yield* readEvals();
        expect(value.promotions).toEqual([
          { promotionId, bundleVersionId: version, state: "awaiting-signature", kinds: [A] },
        ]);
        // The filters narrow the rows and the promotions.
        const narrowed = (yield* readEvals({ kind: B })).value;
        expect(narrowed.rows.map((row) => row.kind)).toEqual([B]);
        expect(narrowed.promotions).toEqual([]);
        const other = (yield* readEvals({ bundleVersionId: uuid7() })).value;
        expect(other.rows).toEqual([]);
        expect(other.promotions).toEqual([]);
      }).pipe(fresh("evals_awaiting")),
  );

  it.effect("INV-16: finance and employees are refused evals and drill; params that do not decode are NotVisible", () =>
    Effect.gen(function* () {
      const outbox = yield* Outbox;
      for (const role of ["finance", "employee"] as const) {
        expect(yield* tagOf(outbox.export("evals", principalOf(role)))).toBe("RoleRefused");
        expect(yield* tagOf(outbox.export("drill", principalOf(role)))).toBe("RoleRefused");
      }
      expect(yield* tagOf(outbox.export("evals", operator, { kind: 3 }))).toBe("NotVisible");
    }).pipe(fresh("evals_roles")),
  );

  it.effect(
    "a read issues six queries with no golden set, seven with one (story 55: the publications), with one version and kind or with many over many days",
    () =>
      Effect.gen(function* () {
        today.day = 1;
        const v1 = uuid7();
        const golden = yield* seedJudged({ kind: A, version: v1, count: 2 });
        // No goldenSet change: query 6 is not issued.
        const noGolden = yield* readEvals();
        expect(noGolden.value.golden).toEqual([]);
        expect(noGolden.queries).toBe(6);
        const proposed = yield* (yield* OperatorChanges).proposeAndApply({
          setting: "goldenSet",
          value: golden.map((jobId) => ({ jobId, kind: A, answer: "no" })),
          who: operator.userId,
          why: "the golden set",
        });
        expect(proposed.loosens).toBe(false);
        const small = yield* readEvals();
        expect(small.value.rows).toHaveLength(1);
        expect(small.queries).toBe(7);

        for (let day = 2; day <= 6; day++) {
          today.day = day;
          for (const kind of [A, B, Kind.make(`books/${day}`)]) {
            const version = uuid7();
            yield* seedJudged({ kind, version, count: 20, wrong: 1 });
            const promotionId = yield* requestPromotion(version);
            yield* finalGate(promotionId, [gateEntry(kind, { passed: true })]);
          }
        }
        const large = yield* readEvals();
        expect(large.value.rows.length).toBeGreaterThan(10);
        expect(large.value.promotions).toHaveLength(15);
        expect(large.queries).toBe(7);
      }).pipe(fresh("evals_queries")),
  );
});
