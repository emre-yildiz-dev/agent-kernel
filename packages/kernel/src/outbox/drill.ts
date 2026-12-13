/**
 * The `drill` export (story 54, REQ-211; INV-9, INV-14): a read-only story of the drill, one row per working day of the
 * range: energy per decision, the judged sample and its counted errors, the alarm and the kinds demoted, and the
 * version live that day. Read-only: nothing is written.
 *
 * Params `{ fromDay?, toDay?, kind? }`: `toDay` defaults to, and is clamped to, the last working day the record holds, so
 * the rows are bounded by the record; `fromDay` defaults to 0. Params that do not decode are `NotVisible`. The `kind`
 * filter narrows the judged sample, its errors, the demotions, the decisions and the overturned jobs; the energy stays
 * for every kind. Seven queries, whatever the count of days or kinds (one when the record or the range is empty):
 * 1. `lastRecordedDay`;
 * 2. `energyBetween` (one query);
 * 3. every `KindDemoted`, `PromotionSigned` and `DayClosed` (story 53, REQ-559);
 * 4. the judged-pool rows whose judged day lies from the range's first signing day (below) to `toDay`, each with
 *    whether it is a judged acceptance (the job's decision is the pack's counted error's issued outcome and the row has
 *    an outcome), as the `evals` export counts;
 * 5. every `DecisionReversed` of the range, with the job's kind and the version of its first `LevelChosen` (story 56,
 *    REQ-566), the version the run trace names;
 * 6. the count of operator changes that needed a second operator (story 56, REQ-567);
 * 7. the jobs decided in the range, counted by decided day and kind (story 56, REQ-564).
 *
 * Each row, by the pure fold {@link drillOf}:
 * - `energyPerDecision`: round(Σ energy / Σ decisions) over the day's `live` rows of energy per decision, with the
 *   label `addEnergy` gives and the first price list; absent when the day has no priced decision;
 * - `judged`: the judged acceptances of that day; `countedErrors`: the counted errors among them;
 * - `demoted`: the kinds whose demotion closed that day (`day-close@1/<day>`, else the demotion's stamp); `alarm`: any;
 * - `bundleVersionId`: the version of the latest `PromotionSigned` stamped on or before that day;
 * - `closeAttempt`: the attempt of the day's `DayClosed`, by its payload's working day (a close is stamped with a later
 *   day), the latest in record order; absent while the day is not closed;
 * - `decisions` (REQ-564): the jobs whose decision was issued that day (the projection's decided day), every level
 *   and every issuer, a kernel rule's included;
 * - `sinceSigning` (REQ-565): the judged acceptances and counted errors from the signing day of the version live that
 *   day through that day; absent before the first signed promotion. The pool is read from the signing day of the
 *   version live on `fromDay`, so a range that starts after a signing still sums from it.
 *
 * And once for the export: `overturned` (REQ-566), every `DecisionReversed` of the range in record order with its
 * job's deciding version; `secondOperatorChanges` (REQ-567), labelled counted, the same rule as the drill command's
 * `loosenedCount`: a change not applied at once (proposed or confirmed) or one with a confirmer.
 */
import { Db } from "@kernel/db/Db";
import { jobs, judgedPool } from "@kernel/db/schema/projection";
import { events } from "@kernel/db/schema/record";
import { confirmations, operatorChanges } from "@kernel/db/schema/settings";
import type { Principal } from "@kernel/domain/api/session";
import { BundleVersionId, JobId } from "@kernel/domain/ids";
import type { DrillExport, DrillRow } from "@kernel/domain/messages/out/exports/drill";
import type { EnergyPerDecision } from "@kernel/domain/messages/out/exports/energy";
import { Kind, WorkingDay } from "@kernel/domain/vocabulary";
import { and, asc, between, eq, inArray, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { Pack } from "../pack.js";
import { energyBetween, lastRecordedDay } from "../record/energy.js";
import { unavailable } from "../record/errors.js";
import { addEnergy } from "../rules/energy.js";
import { NotVisible } from "./errors.js";
import { demotionDayOf } from "./evals.js";

const DrillParams = Schema.Struct({
  fromDay: Schema.optionalKey(WorkingDay),
  toDay: Schema.optionalKey(WorkingDay),
  kind: Schema.optionalKey(Kind),
});
const decodeParams = Schema.decodeUnknownEffect(DrillParams);

/** One judged-pool row of the range. */
export interface DrillPoolRow {
  readonly kind: string;
  readonly outcome: string | null;
  readonly judgedDay: number;
  /** A judged acceptance: the job's decision is the counted error's issued outcome, and the row has an outcome. */
  readonly acceptance: boolean;
}

/** One `KindDemoted`, `PromotionSigned` or `DayClosed`. */
export interface DrillEventRow {
  readonly type: string;
  readonly workingDay: number;
  readonly executionId: string | null;
  readonly position: number;
  readonly payload: unknown;
}

/** One `DecisionReversed` of the range, with its job's kind and deciding version. */
export interface DrillOverturnedRow {
  readonly jobId: string | null;
  readonly workingDay: number;
  readonly kind: string | null;
  readonly bundleVersionId: string | null;
}

/** Everything the fold reads. */
export interface DrillInput {
  readonly fromDay: number;
  readonly toDay: number;
  readonly kind?: string;
  readonly perDecision: ReadonlyArray<EnergyPerDecision>;
  readonly pool: ReadonlyArray<DrillPoolRow>;
  readonly events: ReadonlyArray<DrillEventRow>;
  /** Story 56: the overturned jobs of the range, in record order. Absent: none. */
  readonly overturned?: ReadonlyArray<DrillOverturnedRow>;
  /** Story 56: the jobs decided in the range, by decided day and kind. Absent: none. */
  readonly decided?: ReadonlyArray<{
    readonly decidedDay: number | null;
    readonly kind: string | null;
    readonly n: number;
  }>;
  /** Story 56: the count of operator changes that needed a second operator. Absent: 0. */
  readonly secondOperatorChanges?: number;
}

type Payload = { readonly [key: string]: unknown };

/** The energy per decision of one day: its `live` rows summed; undefined without a priced decision. Pure. */
export const energyPerDecisionOf = (rows: ReadonlyArray<EnergyPerDecision>): DrillRow["energyPerDecision"] => {
  const live = rows.filter((row) => row.purpose === "live");
  const decisions = live.reduce((sum, row) => sum + row.decisions.value, 0);
  if (decisions === 0) return undefined;
  const energy = addEnergy(
    ...live.map((row) => ({
      microUsd: row.energy.microUsd,
      label: row.energy.label,
      priceListVersionIds: [row.energy.priceListVersionId, ...(row.priceListVersionIds ?? [])],
      ...(row.energy.basis === undefined ? {} : { basis: row.energy.basis }),
    })),
  );
  const first = energy.priceListVersionIds[0];
  if (first === undefined) return undefined;
  return {
    microUsd: Math.round(energy.microUsd / decisions),
    label: energy.label,
    priceListVersionId: first,
    ...(energy.basis === undefined ? {} : { basis: energy.basis }),
  };
};

/** The signed promotions, in record order: the working day each was stamped with, and its version. */
const signedOf = (events: ReadonlyArray<DrillEventRow>) =>
  events
    .filter((row) => row.type === "PromotionSigned")
    .sort((a, b) => a.position - b.position)
    .map((row) => ({ workingDay: row.workingDay, version: String((row.payload as Payload).bundleVersionId) }));

/** The signing day of the version live on `day`: the latest signed promotion stamped on or before it. Pure. */
export const signingDayOf = (events: ReadonlyArray<DrillEventRow>, day: number): number | undefined => {
  let signingDay: number | undefined;
  for (const promotion of signedOf(events)) if (promotion.workingDay <= day) signingDay = promotion.workingDay;
  return signingDay;
};

/** The `drill` export from the rows of its queries: one row per working day of `[fromDay, toDay]`. Pure (INV-14). */
export const drillOf = (input: DrillInput): DrillExport => {
  const signed = signedOf(input.events);
  const demotions = input.events
    .filter((row) => row.type === "KindDemoted")
    .map((row) => ({ day: demotionDayOf(row), kind: String((row.payload as Payload).kind) }))
    .filter((demotion) => input.kind === undefined || demotion.kind === input.kind);
  const pool = input.pool.filter((row) => input.kind === undefined || row.kind === input.kind);
  // The day is the payload's, never the stamp (INV-15); a later close of the same day (a retry) wins.
  const closeAttempts = new Map<number, number>();
  for (const row of [...input.events].sort((a, b) => a.position - b.position)) {
    if (row.type !== "DayClosed") continue;
    const { workingDay, attempt } = row.payload as Payload;
    if (typeof workingDay === "number" && typeof attempt === "number") closeAttempts.set(workingDay, attempt);
  }

  const rows: Array<DrillRow> = [];
  const acceptances = pool.filter((row) => row.acceptance);
  const decided = (input.decided ?? []).filter((row) => input.kind === undefined || row.kind === input.kind);
  for (let day = input.fromDay; day <= input.toDay; day++) {
    const energyPerDecision = energyPerDecisionOf(input.perDecision.filter((row) => row.workingDay === day));
    const judgedToday = acceptances.filter((row) => row.judgedDay === day);
    let signingDay: number | undefined;
    for (const promotion of signed) if (promotion.workingDay <= day) signingDay = promotion.workingDay;
    const since =
      signingDay === undefined
        ? undefined
        : acceptances.filter((row) => row.judgedDay >= signingDay && row.judgedDay <= day);
    const demoted = [...new Set(demotions.filter((d) => d.day === day).map((d) => d.kind))].sort();
    let version: string | undefined;
    for (const promotion of signed) if (promotion.workingDay <= day) version = promotion.version;
    const closeAttempt = closeAttempts.get(day);
    rows.push({
      workingDay: WorkingDay.make(day),
      ...(energyPerDecision === undefined ? {} : { energyPerDecision }),
      judged: { value: judgedToday.length, label: "counted" },
      countedErrors: {
        value: judgedToday.filter((row) => row.outcome === "counted-error").length,
        label: "counted",
      },
      alarm: demoted.length > 0,
      demoted: demoted.map((kind) => Kind.make(kind)),
      ...(version === undefined ? {} : { bundleVersionId: BundleVersionId.make(version) }),
      ...(closeAttempt === undefined ? {} : { closeAttempt: { value: closeAttempt, label: "counted" } }),
      decisions: {
        value: decided.filter((row) => row.decidedDay === day).reduce((sum, row) => sum + row.n, 0),
        label: "counted",
      },
      ...(since === undefined
        ? {}
        : {
            sinceSigning: {
              judged: { value: since.length, label: "counted" },
              countedErrors: { value: since.filter((row) => row.outcome === "counted-error").length, label: "counted" },
            },
          }),
    });
  }
  const overturned = (input.overturned ?? [])
    .filter((row) => row.jobId !== null && (input.kind === undefined || row.kind === input.kind))
    .map((row) => ({
      jobId: JobId.make(row.jobId as string),
      workingDay: WorkingDay.make(row.workingDay),
      ...(row.bundleVersionId === null ? {} : { bundleVersionId: BundleVersionId.make(row.bundleVersionId) }),
    }));
  return {
    _tag: "drill",
    rows,
    overturned,
    secondOperatorChanges: { value: input.secondOperatorChanges ?? 0, label: "counted" },
  };
};

/** The `drill` export over the range `params` names, for an operator (the Outbox checks the role). */
export const drillExport = (_principal: Principal, params?: unknown) =>
  Effect.gen(function* () {
    const range = yield* Effect.mapError(decodeParams(params ?? {}), () => new NotVisible());
    const lastDay = yield* lastRecordedDay;
    // Nothing read, so no count of settings changes is claimed.
    const empty: DrillExport = { _tag: "drill", rows: [], overturned: [] };
    if (lastDay === undefined) return empty;
    const toDay = Math.min(range.toDay ?? lastDay, lastDay);
    const fromDay = range.fromDay ?? 0;
    if (fromDay > toDay) return empty;
    const pack = yield* Pack;
    const { perDecision } = yield* energyBetween(fromDay, toDay);
    const { pool, ladderEvents, overturned, secondOperatorChanges, decided } = yield* unavailable(
      Effect.gen(function* () {
        const db = yield* Db;
        const ladderEvents = yield* db
          .select({
            type: events.type,
            workingDay: events.workingDay,
            executionId: events.executionId,
            position: events.position,
            payload: events.payload,
          })
          .from(events)
          .where(inArray(events.type, ["KindDemoted", "PromotionSigned", "DayClosed"]))
          .orderBy(asc(events.position));
        // The running totals of `fromDay` start at the signing day of the version live on it.
        const poolFrom = Math.min(fromDay, signingDayOf(ladderEvents, fromDay) ?? fromDay);
        const pool = yield* db
          .select({
            kind: judgedPool.kind,
            outcome: judgedPool.outcome,
            judgedDay: judgedPool.judgedDay,
            acceptance: sql<boolean>`coalesce(${jobs.decision} = ${pack.countedError.issued} AND ${judgedPool.outcome} IS NOT NULL, false)`,
          })
          .from(judgedPool)
          .innerJoin(jobs, eq(jobs.jobId, judgedPool.jobId))
          .where(between(judgedPool.judgedDay, poolFrom, toDay));
        // The version of the job's first `LevelChosen`, as the run trace names it. The inner table is aliased, so
        // `events` below is the outer row.
        const overturned = yield* db
          .select({
            jobId: events.jobId,
            workingDay: events.workingDay,
            kind: jobs.kind,
            bundleVersionId: sql<
              string | null
            >`(SELECT l.payload->>'bundleVersionId' FROM record.events l WHERE l.job_id = ${events.jobId} AND l.type = 'LevelChosen' ORDER BY l.position LIMIT 1)`,
          })
          .from(events)
          .leftJoin(jobs, eq(jobs.jobId, events.jobId))
          .where(and(eq(events.type, "DecisionReversed"), between(events.workingDay, fromDay, toDay)))
          .orderBy(asc(events.position));
        const [counted] = yield* db
          .select({
            n: sql<number>`count(*)::int`,
          })
          .from(operatorChanges)
          .where(
            sql`${operatorChanges.appliedAt} IS NULL OR EXISTS (SELECT 1 FROM ${confirmations} WHERE ${confirmations.changeId} = ${operatorChanges.id})`,
          );
        const decided = yield* db
          .select({ decidedDay: jobs.decidedDay, kind: jobs.kind, n: sql<number>`count(*)::int` })
          .from(jobs)
          .where(between(jobs.decidedDay, fromDay, toDay))
          .groupBy(jobs.decidedDay, jobs.kind);
        return { pool, ladderEvents, overturned, secondOperatorChanges: counted?.n ?? 0, decided };
      }),
    );
    return drillOf({
      fromDay,
      toDay,
      ...(range.kind === undefined ? {} : { kind: range.kind }),
      perDecision,
      pool,
      events: ladderEvents,
      overturned,
      secondOperatorChanges,
      decided,
    });
  });
