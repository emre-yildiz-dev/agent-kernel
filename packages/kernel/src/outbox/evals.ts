/**
 * The `evals` export (story 54, REQ-209, REQ-210, REQ-402, REQ-404, REQ-520, REQ-544, REQ-551; INV-9, INV-14, INV-27):
 * per bundle version and kind, the judged pool, the replays, the gate, the signer, the ladder and alarm state and the
 * 95% upper bound on the counted error rate; the promotions and where each stands, so an operator can sign one; the
 * ladder's history; and finance's agreement with the golden set per working day. Read-only: nothing is written.
 *
 * Params `{ kind?, bundleVersionId? }` (the catalogue's filters): they narrow the rows and the promotions. Params that
 * do not decode are `NotVisible`.
 *
 * At most seven queries, in this order, whatever the count of versions, kinds or days:
 * 1. every `PromotionRequested`, `GateComputed`, `PromotionSigned`, `PromotionRefused`, `KindDemoted` and
 *    `KindOverridden`, in append order;
 * 2. the judged pool per version and kind: `judged_pool` joined with `jobs` and with the job's latest `LevelChosen`
 *    (the version that decided it). Judged: the pack's counted error's issued outcome, with an outcome. A job without
 *    a `LevelChosen` is left out;
 * 3. the `ReplayEnded` of promotions (a distillation's are left out) per promotion, version and the replayed job's
 *    kind; a row shows the count of its version's latest promotion, the one its gate comes from;
 * 4. the `ladder` projection;
 * 5. the latest applied `goldenSet` operator change (as `Settings` folds it);
 * 6. only when the golden set is not empty: every `VerdictReceived` of a golden job, with its derived kind;
 * 7. every `BundleVersionPublished`'s version id, publisher and working day, in append order (story 55, REQ-562):
 *    never the bundle's content.
 *
 * A refused promotion carries the reason of its `PromotionRefused` (story 55, REQ-563).
 *
 * `alarm` holds when a `KindDemoted` of the version and kind is recorded after the latest grant of that version and
 * kind, by record position: a `PromotionSigned` of the version naming the kind, or a `KindOverridden` that earns the
 * kind for the live version (only when the live version's signing named it, the ladder rule's `overrideEarns`). A
 * restored kind's alarm clears; another version's signing does not clear it.
 *
 * The fold {@link evalsOf} is pure (INV-14). The bound comes only from `clopperPearsonUpper` (INV-27) and is shown per
 * kind only, never across kinds (REQ-404).
 */
import { Db } from "@kernel/db/Db";
import { jobs, judgedPool, ladder } from "@kernel/db/schema/projection";
import { events } from "@kernel/db/schema/record";
import type { Principal } from "@kernel/domain/api/session";
import { BundleVersionId, PromotionId, UserId } from "@kernel/domain/ids";
import type {
  BundlePublication,
  EvalsExport,
  EvalsRow,
  GoldenAgreement,
  LadderChange,
  PromotionListing,
} from "@kernel/domain/messages/out/exports/evals";
import type { LabelledCount } from "@kernel/domain/numbers";
import { type Actor, Kind, WorkingDay } from "@kernel/domain/vocabulary";
import { and, asc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";
import { Effect, Schema } from "effect";
import { Pack } from "../pack.js";
import { unavailable } from "../record/errors.js";
import { overrideEarns } from "../rules/ladder.js";
import { clopperPearsonUpper } from "../rules/stats.js";
import { latestApplied } from "../settings/Settings.js";
import { type GoldenEntry, goldenAnswersOf } from "../workflows/promotion/choices.js";
import { finalGateStep } from "../workflows/promotion/steps.js";
import { NotVisible } from "./errors.js";

/** The confidence of the upper bound (AD-24 rule 4). */
export const BOUND_CONFIDENCE = 0.95;

/** The event types query 1 reads. */
export const EVALS_EVENT_TYPES = [
  "PromotionRequested",
  "GateComputed",
  "PromotionSigned",
  "PromotionRefused",
  "KindDemoted",
  "KindOverridden",
] as const;

const EvalsParams = Schema.Struct({
  kind: Schema.optionalKey(Kind),
  bundleVersionId: Schema.optionalKey(BundleVersionId),
});
export type EvalsParams = typeof EvalsParams.Type;
const decodeParams = Schema.decodeUnknownEffect(EvalsParams);

// ── What the queries hand the fold ──────────────────────────────────

/** One event of query 1: its type, stamp, key, position and payload (the encoded event). */
export interface EvalsEventRow {
  readonly type: string;
  readonly workingDay: number;
  readonly executionId: string | null;
  readonly stepName: string | null;
  readonly position: number;
  readonly payload: unknown;
}

/** One (version, kind) of the judged pool: judged acceptances and counted errors among them. */
export interface PoolCount {
  readonly bundleVersionId: string;
  readonly kind: string;
  readonly judged: number;
  readonly countedErrors: number;
}

/** One (promotion, version, kind) of a promotion's replays. */
export interface ReplayCount {
  readonly promotionId: string;
  readonly bundleVersionId: string;
  readonly kind: string;
  readonly replayed: number;
}

/** One row of the ladder projection. */
export interface LadderRow {
  readonly kind: string;
  readonly earned: boolean;
}

/** One finance verdict on a golden job, with the kind the kernel derived for the job (null: none). */
export interface GoldenVerdict {
  readonly jobId: string;
  readonly verdict: string;
  readonly workingDay: number;
  readonly position: number;
  readonly derivedKind: string | null;
}

/** One `BundleVersionPublished` of query 7: the version, its publisher and the day. */
export interface Publication {
  readonly bundleVersionId: string;
  readonly by: string;
  readonly workingDay: number;
}

/** Everything the fold reads. */
export interface EvalsInput {
  readonly events: ReadonlyArray<EvalsEventRow>;
  readonly pool: ReadonlyArray<PoolCount>;
  readonly replays: ReadonlyArray<ReplayCount>;
  readonly ladder: ReadonlyArray<LadderRow>;
  readonly golden: ReadonlyArray<GoldenEntry>;
  readonly goldenVerdicts: ReadonlyArray<GoldenVerdict>;
  /** Query 7, in append order. Absent: none. */
  readonly publications?: ReadonlyArray<Publication>;
}

/** The export as the builder sends it: history and golden always present. */
export type EvalsValue = EvalsExport & {
  readonly history: ReadonlyArray<LadderChange>;
  readonly golden: ReadonlyArray<GoldenAgreement>;
  readonly versions: ReadonlyArray<BundlePublication>;
};

// ── The fold ────────────────────────────────────────────────────────

const counted = (value: number): LabelledCount => ({ value, label: "counted" });

interface GateEntry {
  readonly kind: string;
  readonly look?: number;
  readonly countedErrors: number;
  readonly passed: boolean;
  readonly notEnoughEvidence: boolean;
  readonly misassignedGolden: number;
}

interface Promotion {
  readonly promotionId: string;
  readonly bundleVersionId: string;
  readonly position: number;
  gate?: ReadonlyArray<GateEntry>;
  final: boolean;
  signed: boolean;
  refused: boolean;
  refusal?: NonNullable<PromotionListing["refusal"]>;
}

type Payload = { readonly [key: string]: unknown };
const payloadOf = (row: EvalsEventRow): Payload => row.payload as Payload;

/** The day a demotion belongs to: the closed day of its key `day-close@1/<n>`, else its stamp. */
export const demotionDayOf = (row: { readonly executionId: string | null; readonly workingDay: number }): number => {
  const match = /^day-close@1\/(-?\d+)$/.exec(row.executionId ?? "");
  return match?.[1] === undefined ? row.workingDay : Number(match[1]);
};

const key = (version: string, kind: string) => `${version}\u0000${kind}`;

/** The per-day agreement of finance with the golden set: each job's last verdict of the day. Pure. */
export const goldenAgreementOf = (
  golden: ReadonlyArray<GoldenEntry>,
  verdicts: ReadonlyArray<GoldenVerdict>,
): ReadonlyArray<GoldenAgreement> => {
  const known = new Map(golden.map((entry) => [String(entry.jobId), entry]));
  // Per day, per job: the verdict with the highest position.
  const byDay = new Map<number, Map<string, GoldenVerdict>>();
  for (const verdict of verdicts) {
    if (!known.has(verdict.jobId)) continue;
    const day = byDay.get(verdict.workingDay) ?? new Map<string, GoldenVerdict>();
    const held = day.get(verdict.jobId);
    if (held === undefined || held.position < verdict.position) day.set(verdict.jobId, verdict);
    byDay.set(verdict.workingDay, day);
  }
  return [...byDay.entries()]
    .sort(([a], [b]) => a - b)
    .map(([workingDay, day]) => {
      let agree = 0;
      let otherKind = 0;
      for (const verdict of day.values()) {
        const entry = known.get(verdict.jobId);
        if (entry === undefined) continue;
        if (verdict.verdict === entry.answer) agree++;
        // As the gate's `misassignedGolden`: a job with no derived kind is not of another kind.
        if (verdict.derivedKind !== null && verdict.derivedKind !== entry.kind) otherKind++;
      }
      return {
        workingDay: WorkingDay.make(workingDay),
        judged: counted(day.size),
        agree: counted(agree),
        otherKind: counted(otherKind),
      };
    });
};

/** The `evals` export from the rows of its queries, narrowed by `params`. Pure (INV-14). */
export const evalsOf = (input: EvalsInput, params: EvalsParams = {}): EvalsValue => {
  const promotions = new Map<string, Promotion>();
  /** Each version's latest promotion, by the position of its request. */
  const latestPromotionOf = new Map<string, Promotion>();
  /** Each version's latest signer. */
  const signerOf = new Map<string, string>();
  let liveVersion: string | undefined;
  /** Each kind's latest grant, and each (version, kind)'s latest demotion, by record position. */
  const grantedAt = new Map<string, number>();
  /** The kinds the live version's `PromotionSigned` named, as the ladder rule tracks them. */
  let liveSigned = new Set<Kind>();
  const demotedAt = new Map<string, number>();
  const history: Array<LadderChange> = [];

  for (const row of input.events) {
    const p = payloadOf(row);
    switch (row.type) {
      case "PromotionRequested": {
        const promotion: Promotion = {
          promotionId: String(p.promotionId),
          bundleVersionId: String(p.bundleVersionId),
          position: row.position,
          final: false,
          signed: false,
          refused: false,
        };
        promotions.set(promotion.promotionId, promotion);
        latestPromotionOf.set(promotion.bundleVersionId, promotion);
        break;
      }
      case "GateComputed": {
        const promotion = promotions.get(String(p.promotionId));
        if (promotion === undefined) break;
        // Per-kind status is cumulative: the latest by position holds every kind's answer.
        promotion.gate = p.kinds as ReadonlyArray<GateEntry>;
        if (row.stepName === finalGateStep) promotion.final = true;
        break;
      }
      case "PromotionSigned": {
        const version = String(p.bundleVersionId);
        const promotion = promotions.get(String(p.promotionId));
        if (promotion !== undefined) promotion.signed = true;
        signerOf.set(version, String(p.signer));
        liveVersion = version;
        liveSigned = new Set((p.kinds as ReadonlyArray<string>).map((kind) => Kind.make(kind)));
        for (const kind of p.kinds as ReadonlyArray<string>) {
          grantedAt.set(key(version, kind), row.position);
          history.push({
            workingDay: WorkingDay.make(row.workingDay),
            kind: Kind.make(kind),
            change: "signed",
            bundleVersionId: BundleVersionId.make(version),
            by: UserId.make(String(p.signer)),
          });
        }
        break;
      }
      case "PromotionRefused": {
        const promotion = promotions.get(String(p.promotionId));
        if (promotion !== undefined) {
          promotion.refused = true;
          promotion.refusal = p.reason as NonNullable<PromotionListing["refusal"]>;
        }
        break;
      }
      case "KindDemoted": {
        demotedAt.set(key(String(p.bundleVersionId), String(p.kind)), row.position);
        history.push({
          workingDay: WorkingDay.make(demotionDayOf(row)),
          kind: Kind.make(String(p.kind)),
          change: "demoted",
          bundleVersionId: BundleVersionId.make(String(p.bundleVersionId)),
        });
        break;
      }
      case "KindOverridden": {
        // A restore grants only what the live version's signing named (the ladder rule's `overrideEarns`).
        const override = { kind: Kind.make(String(p.kind)), earned: p.earned === true };
        if (liveVersion !== undefined && overrideEarns(liveSigned, override)) {
          grantedAt.set(key(liveVersion, override.kind), row.position);
        }
        history.push({
          workingDay: WorkingDay.make(row.workingDay),
          kind: Kind.make(String(p.kind)),
          change: "overridden",
          by: UserId.make(String(p.by)),
          reason: String(p.reason),
          earned: p.earned === true,
        });
        break;
      }
    }
  }

  const pool = new Map(input.pool.map((row) => [key(row.bundleVersionId, row.kind), row]));
  // One promotion replays the candidate and, where missing, the live version: keyed by the replayed version too.
  const replays = new Map(
    input.replays.map((row) => [key(key(row.promotionId, row.bundleVersionId), row.kind), row.replayed]),
  );
  const alarmOn = (version: string, kind: string): boolean =>
    (demotedAt.get(key(version, kind)) ?? -1) > (grantedAt.get(key(version, kind)) ?? -1);
  const earnedKinds = new Set(input.ladder.filter((row) => row.earned).map((row) => row.kind));

  // The versions and each one's kinds: its pool's, and those of its latest promotion's latest gate.
  const kindsOf = new Map<string, Set<string>>();
  const addKind = (version: string, kind: string) => {
    const kinds = kindsOf.get(version) ?? new Set<string>();
    kinds.add(kind);
    kindsOf.set(version, kinds);
  };
  for (const row of input.pool) addKind(row.bundleVersionId, row.kind);
  for (const promotion of latestPromotionOf.values()) {
    if (!kindsOf.has(promotion.bundleVersionId)) kindsOf.set(promotion.bundleVersionId, new Set());
    for (const entry of promotion.gate ?? []) addKind(promotion.bundleVersionId, entry.kind);
  }

  const rows: Array<EvalsRow> = [];
  for (const version of [...kindsOf.keys()].sort()) {
    if (params.bundleVersionId !== undefined && params.bundleVersionId !== version) continue;
    const latest = latestPromotionOf.get(version);
    const gate = latest?.gate;
    const signer = signerOf.get(version);
    for (const kind of [...(kindsOf.get(version) ?? [])].sort()) {
      if (params.kind !== undefined && params.kind !== kind) continue;
      const judged = pool.get(key(version, kind))?.judged ?? 0;
      const errors = Math.min(pool.get(key(version, kind))?.countedErrors ?? 0, judged);
      const entry = gate?.find((candidate) => candidate.kind === kind);
      rows.push({
        bundleVersionId: BundleVersionId.make(version),
        kind: Kind.make(kind),
        judged: counted(judged),
        countedErrors: counted(errors),
        replayed: counted(latest === undefined ? 0 : (replays.get(key(key(latest.promotionId, version), kind)) ?? 0)),
        ...(entry?.look === undefined ? {} : { look: counted(entry.look) }),
        ...(signer === undefined ? {} : { signer: UserId.make(signer) }),
        earned: earnedKinds.has(kind) && version === liveVersion,
        alarm: alarmOn(version, kind),
        upperBound: { value: clopperPearsonUpper(errors, judged, BOUND_CONFIDENCE), label: "estimated" },
        ...(entry === undefined
          ? {}
          : {
              gate: {
                countedErrors: counted(entry.countedErrors),
                passed: entry.passed,
                notEnoughEvidence: entry.notEnoughEvidence,
                misassignedGolden: counted(entry.misassignedGolden),
              },
            }),
      });
    }
  }

  const listings: Array<PromotionListing> = [];
  for (const promotion of promotions.values()) {
    if (params.bundleVersionId !== undefined && params.bundleVersionId !== promotion.bundleVersionId) continue;
    const kinds = (promotion.gate ?? []).filter((entry) => entry.passed).map((entry) => Kind.make(entry.kind));
    if (params.kind !== undefined && !kinds.includes(params.kind)) continue;
    listings.push({
      promotionId: PromotionId.make(promotion.promotionId),
      bundleVersionId: BundleVersionId.make(promotion.bundleVersionId),
      state: promotion.signed
        ? "signed"
        : promotion.refused
          ? "refused"
          : promotion.final
            ? "awaiting-signature"
            : "replaying",
      kinds,
      ...(!promotion.signed && promotion.refused && promotion.refusal !== undefined
        ? { refusal: promotion.refusal }
        : {}),
    });
  }

  const versions = (input.publications ?? [])
    .filter((row) => params.bundleVersionId === undefined || params.bundleVersionId === row.bundleVersionId)
    .map(
      (row): BundlePublication => ({
        bundleVersionId: BundleVersionId.make(row.bundleVersionId),
        publishedBy: (row.by === "bootstrap" ? "bootstrap" : UserId.make(row.by)) as Actor,
        workingDay: WorkingDay.make(row.workingDay),
      }),
    );

  return {
    _tag: "evals",
    rows,
    promotions: listings,
    history,
    golden: goldenAgreementOf(input.golden, input.goldenVerdicts),
    versions,
  };
};

// ── The queries ─────────────────────────────────────────────────────

const subquery = new QueryBuilder();

/** The version that decided a pooled job: its latest `LevelChosen`'s, else null. */
const decidingVersion = sql<
  string | null
>`(SELECT ${events.payload}->>'bundleVersionId' FROM ${events} WHERE ${events.jobId} = ${judgedPool.jobId} AND ${events.type} = 'LevelChosen' ORDER BY ${events.position} DESC LIMIT 1)`;

/** Query 2: judged acceptances and counted errors per deciding version and kind. */
const poolCounts = (issued: string) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const pooled = subquery
      .select({
        version: decidingVersion.as("version"),
        kind: judgedPool.kind,
        judged:
          sql<number>`CASE WHEN ${jobs.decision} = ${issued} AND ${judgedPool.outcome} IS NOT NULL THEN 1 ELSE 0 END`.as(
            "judged",
          ),
        wrong: sql<number>`CASE WHEN ${judgedPool.outcome} = 'counted-error' THEN 1 ELSE 0 END`.as("wrong"),
      })
      .from(judgedPool)
      .innerJoin(jobs, eq(jobs.jobId, judgedPool.jobId))
      .as("pooled");
    const rows = yield* db
      .select({
        version: pooled.version,
        kind: pooled.kind,
        judged: sql<number>`sum(${pooled.judged})::int`,
        wrong: sql<number>`sum(${pooled.wrong})::int`,
      })
      .from(pooled)
      .where(isNotNull(pooled.version))
      .groupBy(pooled.version, pooled.kind);
    return rows.map(
      (row): PoolCount => ({
        bundleVersionId: String(row.version),
        kind: row.kind,
        judged: Number(row.judged),
        countedErrors: Number(row.wrong),
      }),
    );
  });

const replayVersion = sql<string>`${events.payload}->>'bundleVersionId'`;
const replayPromotion = sql<string>`${events.payload}->>'promotionId'`;

/** Query 3: the promotions' `ReplayEnded` per promotion, version and the replayed job's kind. */
const replayCounts = Effect.gen(function* () {
  const db = yield* Db;
  const rows = yield* db
    .select({
      promotionId: replayPromotion,
      version: replayVersion,
      kind: jobs.kind,
      replayed: sql<number>`count(*)::int`,
    })
    .from(events)
    .innerJoin(jobs, eq(jobs.jobId, sql`(${events.payload}->>'jobId')::uuid`))
    .where(
      and(eq(events.type, "ReplayEnded"), sql`${events.payload}->>'promotionId' IS NOT NULL`, isNotNull(jobs.kind)),
    )
    .groupBy(replayPromotion, replayVersion, jobs.kind);
  return rows.map(
    (row): ReplayCount => ({
      promotionId: row.promotionId,
      bundleVersionId: row.version,
      kind: String(row.kind),
      replayed: Number(row.replayed),
    }),
  );
});

/** The `evals` export, for an operator (the Outbox checks the role). */
export const evalsExport = (_principal: Principal, params?: unknown) =>
  Effect.gen(function* () {
    const filters = yield* Effect.mapError(decodeParams(params ?? {}), () => new NotVisible());
    const pack = yield* Pack;
    const input = yield* unavailable(
      Effect.gen(function* () {
        const db = yield* Db;
        const eventRows = yield* db
          .select({
            type: events.type,
            workingDay: events.workingDay,
            executionId: events.executionId,
            stepName: events.stepName,
            position: events.position,
            payload: events.payload,
          })
          .from(events)
          .where(inArray(events.type, [...EVALS_EVENT_TYPES]))
          .orderBy(asc(events.position));
        const pool = yield* poolCounts(pack.countedError.issued);
        const replays = yield* replayCounts;
        const ladderRows = yield* db.select({ kind: ladder.kind, earned: ladder.earned }).from(ladder);
        const goldenChange = yield* latestApplied(db, "goldenSet");
        const value = goldenChange?.value;
        const golden = goldenAnswersOf(pack, Array.isArray(value) ? value : []);
        const goldenVerdicts =
          golden.length === 0
            ? []
            : (yield* db
                .select({
                  jobId: events.jobId,
                  verdict: sql<string>`${events.payload}->>'verdict'`,
                  workingDay: events.workingDay,
                  position: events.position,
                  derivedKind: jobs.kind,
                })
                .from(events)
                .leftJoin(jobs, eq(jobs.jobId, events.jobId))
                .where(
                  and(
                    eq(events.type, "VerdictReceived"),
                    inArray(
                      events.jobId,
                      golden.map((entry) => entry.jobId),
                    ),
                  ),
                )
                .orderBy(asc(events.position))).map(
                (row): GoldenVerdict => ({
                  jobId: String(row.jobId),
                  verdict: row.verdict,
                  workingDay: row.workingDay,
                  position: row.position,
                  derivedKind: row.derivedKind,
                }),
              );
        const publications = yield* db
          .select({
            bundleVersionId: sql<string>`${events.payload}->>'bundleVersionId'`,
            by: sql<string>`${events.payload}->>'by'`,
            workingDay: events.workingDay,
          })
          .from(events)
          .where(eq(events.type, "BundleVersionPublished"))
          .orderBy(asc(events.position));
        const input: EvalsInput = {
          events: eventRows,
          publications,
          pool,
          replays,
          ladder: ladderRows,
          golden,
          goldenVerdicts,
        };
        return input;
      }),
    );
    return evalsOf(input, filters);
  });
