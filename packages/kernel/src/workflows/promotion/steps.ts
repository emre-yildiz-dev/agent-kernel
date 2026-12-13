/**
 * The steps of `promotion@1` (story 50, REQ-192 to REQ-197, REQ-289, REQ-389, REQ-390, REQ-519, REQ-539, REQ-543;
 * AD-4, AD-5, AD-11, AD-14) and the record reads they and the Inbox share.
 *
 * Every step returns ids, counts and tags (INV-5). A step that appends looks for its own keyed event first and returns
 * what it holds; an append under a stored key stores nothing. No step retries.
 *
 * - `order`: each kind's gate order, fixed AS OF the promotion's `PromotionRequested` (its record position and working
 *   day), with the live version as of that position. A second engine build fixes the same order.
 * - `batch/<n>/start`: starts this batch's replays without waiting (`{ discard: true }`, INV-4): the new version's, and
 *   the live version's where no reusable live result exists.
 * - `batch/<n>/check/<i>`: how many of this batch's results are still missing.
 * - `batch/<n>/gate`: the gate per open kind; appends `GateComputed`.
 * - `decide`: refuses (no kind passed, the cap) or awaits the signature.
 * - `gate/final`: the final `GateComputed`, which the Inbox reads as "awaiting signature".
 * - `commit`: verifies the review the signature names and commits the promotion.
 *
 * Replay results are read from `ReplayEnded` events that carry a promotion id: a distillation's are never read. A live
 * result is reused only from a `ReplayEnded` naming the live version fixed in `order`, the first by record position
 * per job. A replay with no `ReplayEnded` has no result yet; it is never an acceptance.
 */
import { Db } from "@kernel/db/Db";
import { jobs, judgedPool } from "@kernel/db/schema/projection";
import { events } from "@kernel/db/schema/record";
import { promotions } from "@kernel/db/schema/settings";
import type { PromotionSigned } from "@kernel/domain/events/ladder";
import type { GateComputed, PromotionRefused } from "@kernel/domain/events/promotion";
import { BundleVersionId, JobId, type PromotionId, ReviewId, UserId } from "@kernel/domain/ids";
import { NonNegativeInt } from "@kernel/domain/numbers";
import { Kind } from "@kernel/domain/vocabulary";
import { and, asc, desc, eq, inArray, lt, lte, sql } from "drizzle-orm";
import { Effect, Option, Schema } from "effect";
import type { WorkflowEngine } from "effect/workflow";
import { Reviews } from "../../memory/Reviews.js";
import { Pack } from "../../pack.js";
import { narrow, unavailable } from "../../record/errors.js";
import { judgedPoolAsOf } from "../../record/judgedPool.js";
import type { PackEvent } from "../../record/projection.js";
import { outcomeTypes, Record } from "../../record/Record.js";
import { type GateReceipt, type GateReplay, gate, gateOrder } from "../../rules/gate.js";
import { Settings } from "../../settings/Settings.js";
import {
  capRefuses,
  type GoldenEntry,
  type GoldenFacts,
  gateKinds,
  goldenAnswersOf,
  goldenEntriesOf,
} from "./choices.js";

/** The step names that are not per batch. Frozen with the workflow's name. */
export const orderStep = "order";
export const decideStep = "decide";
export const finalGateStep = "gate/final";
export const commitStep = "commit";

/** The step names of batch `n`. Frozen with the workflow's name. */
export const batchSteps = (n: number) => ({
  start: `batch/${n}/start`,
  poll: (i: number) => `batch/${n}/poll/${i}`,
  check: (i: number) => `batch/${n}/check/${i}`,
  gate: `batch/${n}/gate`,
});

/** The promotion has no `PromotionRequested`: the workflow was started for a promotion the Inbox never accepted. */
export class PromotionNotRequested extends Schema.TaggedError<PromotionNotRequested>()("PromotionNotRequested", {}) {}

/** The record names no live version: neither a signed promotion nor the bootstrap's version. */
export class LiveVersionUnknown extends Schema.TaggedError<LiveVersionUnknown>()("LiveVersionUnknown", {}) {}

const Look = Schema.Literals([437, 636, 810, 971]);

/** One receipt of a kind's order: ids, a tag (the verdict or known answer) and a day. */
export const OrderedReceipt = Schema.Struct({ jobId: JobId, verdict: Schema.String, judgedDay: NonNegativeInt });

/** `order`'s result: the live version fixed as of the request, and each kind's order (kinds with an empty one left out). */
export const OrderResult = Schema.Struct({
  liveVersion: BundleVersionId,
  kinds: Schema.Array(
    Schema.Struct({ kind: Kind, misassignedGolden: NonNegativeInt, receipts: Schema.Array(OrderedReceipt) }),
  ),
});
export type OrderResult = typeof OrderResult.Type;

/**
 * A kind's state after a batch: still open, or stopped (passed, failed, exhausted its order, or a result missing
 * after the poll limit), with the answer's look and counted errors.
 */
export const KindStatus = Schema.Struct({
  kind: Kind,
  status: Schema.Literals(["open", "passed", "failed", "exhausted", "missing"]),
  look: Schema.optionalKey(Look),
  countedErrors: NonNegativeInt,
});
export type KindStatus = typeof KindStatus.Type;

export const KindStatuses = Schema.Array(KindStatus);

/** `decide`'s result. */
export const DecideResult = Schema.Literals(["refused", "await"]);

/** The workflow's (and `commit`'s) result. */
export const PromotionEnd = Schema.Literals(["signed", "refused"]);
export type PromotionEnd = typeof PromotionEnd.Type;

/** What every step of one promotion is a function of. */
export interface PromotionContext {
  readonly promotionId: PromotionId;
  /** The version under the gate. */
  readonly bundleVersionId: BundleVersionId;
  readonly executionId: string;
}

// ---------------------------------------------------------------------------------------------------------------------
// Record reads, shared with the Inbox.

const payloadOf = (row: { readonly payload: unknown }) => row.payload as { readonly [key: string]: unknown };

/** The promotion's `PromotionRequested`: its position, its working day, the version and the requester. */
export const requestOf = (promotionId: PromotionId) =>
  unavailable(
    Effect.gen(function* () {
      const db = yield* Db;
      const [row] = yield* db
        .select({ position: events.position, workingDay: events.workingDay, payload: events.payload })
        .from(events)
        .where(and(eq(events.type, "PromotionRequested"), sql`${events.payload}->>'promotionId' = ${promotionId}`))
        .orderBy(asc(events.position))
        .limit(1);
      if (row === undefined) return Option.none();
      return Option.some({
        position: row.position,
        workingDay: row.workingDay,
        bundleVersionId: BundleVersionId.make(String(payloadOf(row).bundleVersionId)),
      });
    }),
  );

/** Who published a bundle version (`BundleVersionPublished.by`): a user id or `bootstrap`; none when unpublished. */
export const publisherOf = (bundleVersionId: BundleVersionId) =>
  unavailable(
    Effect.gen(function* () {
      const db = yield* Db;
      const [row] = yield* db
        .select({ payload: events.payload })
        .from(events)
        .where(
          and(
            eq(events.type, "BundleVersionPublished"),
            sql`${events.payload}->>'bundleVersionId' = ${bundleVersionId}`,
          ),
        )
        .orderBy(asc(events.position))
        .limit(1);
      return row === undefined ? Option.none<string>() : Option.some(String(payloadOf(row).by));
    }),
  );

/** The types of the promotion's events, by id, in append order, with the step that appended each. */
const promotionEvents = (promotionId: PromotionId, types: ReadonlyArray<string>) =>
  unavailable(
    Effect.gen(function* () {
      const db = yield* Db;
      return yield* db
        .select({ type: events.type, stepName: events.stepName })
        .from(events)
        .where(and(inArray(events.type, [...types]), sql`${events.payload}->>'promotionId' = ${promotionId}`))
        .orderBy(asc(events.position));
    }),
  );

/**
 * Whether the promotion waits for its signature: its final `GateComputed` (step `gate/final`) is recorded and it is
 * neither signed nor refused.
 */
export const awaitingSignature = (promotionId: PromotionId) =>
  Effect.map(
    promotionEvents(promotionId, ["GateComputed", "PromotionSigned", "PromotionRefused"]),
    (rows) =>
      rows.some((row) => row.type === "GateComputed" && row.stepName === finalGateStep) &&
      !rows.some((row) => row.type === "PromotionSigned" || row.type === "PromotionRefused"),
  );

/** The live version as of a record position: the latest `PromotionSigned` below it, else the bootstrap's version. */
const liveVersionBelow = (position: number) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const [signed] = yield* db
      .select({ payload: events.payload })
      .from(events)
      .where(and(eq(events.type, "PromotionSigned"), lt(events.position, position)))
      .orderBy(desc(events.position))
      .limit(1);
    if (signed !== undefined) return BundleVersionId.make(String(payloadOf(signed).bundleVersionId));
    const [seeded] = yield* db
      .select({ payload: events.payload })
      .from(events)
      .where(and(eq(events.type, "BundleVersionPublished"), sql`${events.payload}->>'by' = 'bootstrap'`))
      .orderBy(asc(events.position))
      .limit(1);
    if (seeded === undefined) return yield* new LiveVersionUnknown();
    return BundleVersionId.make(String(payloadOf(seeded).bundleVersionId));
  });

/** The record's facts about the golden jobs as of a position: pool day, outcome day, and the derived kind. */
const goldenFactsOf = (jobIds: ReadonlyArray<string>, position: number) =>
  Effect.gen(function* () {
    const pooledDay = new Map<string, number>();
    const outcomeDay = new Map<string, number>();
    const derivedKind = new Map<string, string>();
    if (jobIds.length === 0) return { pooledDay, outcomeDay, derivedKind };
    const db = yield* Db;
    const verdictPosition = sql`(SELECT max(${events.position}) FROM ${events} WHERE ${events.jobId} = ${judgedPool.jobId} AND ${events.type} = 'VerdictReceived')`;
    const pooled = yield* db
      .select({ jobId: judgedPool.jobId, judgedDay: judgedPool.judgedDay })
      .from(judgedPool)
      .where(and(inArray(judgedPool.jobId, [...jobIds]), sql`${verdictPosition} <= ${position}`));
    for (const row of pooled) pooledDay.set(row.jobId, row.judgedDay);
    const outcomes = yield* db
      .select({ jobId: events.jobId, workingDay: events.workingDay })
      .from(events)
      .where(
        and(
          inArray(events.type, [...outcomeTypes]),
          inArray(events.jobId, [...jobIds]),
          lte(events.position, position),
        ),
      );
    for (const row of outcomes) if (row.jobId !== null) outcomeDay.set(row.jobId, row.workingDay);
    const derived = yield* db
      .select({ jobId: jobs.jobId, kind: jobs.kind })
      .from(jobs)
      .where(inArray(jobs.jobId, [...jobIds]));
    for (const row of derived) if (row.kind !== null) derivedKind.set(row.jobId, row.kind);
    return { pooledDay, outcomeDay, derivedKind } satisfies GoldenFacts & { derivedKind: Map<string, string> };
  });

/** One replay result as the record holds it. */
interface ReplayRow {
  readonly jobId: string;
  readonly promotionId: string | undefined;
  readonly bundleVersionId: string;
  readonly result: string;
}

/** The `ReplayEnded` events of these jobs, in append order; only those below `belowPosition` when it is given. */
const replayRowsOf = (jobIds: ReadonlyArray<string>, belowPosition?: number) =>
  Effect.gen(function* () {
    if (jobIds.length === 0) return [] as ReadonlyArray<ReplayRow>;
    const db = yield* Db;
    const rows = yield* db
      .select({ payload: events.payload })
      .from(events)
      .where(
        and(
          eq(events.type, "ReplayEnded"),
          inArray(events.jobId, [...jobIds]),
          belowPosition === undefined ? undefined : lt(events.position, belowPosition),
        ),
      )
      .orderBy(asc(events.position));
    return rows.map((row): ReplayRow => {
      const payload = payloadOf(row);
      return {
        jobId: String(payload.jobId),
        promotionId: typeof payload.promotionId === "string" ? payload.promotionId : undefined,
        bundleVersionId: String(payload.bundleVersionId),
        result: String(payload.result),
      };
    });
  });

/**
 * The results a promotion counts, per job: the new version's from this promotion's own replays, and the live
 * version's from any promotion's `ReplayEnded` naming the live version (first by position). A distillation's
 * `ReplayEnded`, which carries no promotion id, is never read.
 */
const resultsOf = (ctx: PromotionContext, liveVersion: BundleVersionId, rows: ReadonlyArray<ReplayRow>) => {
  const fresh = new Map<string, string>();
  const live = new Map<string, string>();
  for (const row of rows) {
    if (row.promotionId === undefined) continue;
    if (row.promotionId === ctx.promotionId && row.bundleVersionId === ctx.bundleVersionId) {
      if (!fresh.has(row.jobId)) fresh.set(row.jobId, row.result);
    }
    if (row.bundleVersionId === liveVersion && !live.has(row.jobId)) live.set(row.jobId, row.result);
  }
  return { fresh, live };
};

// ---------------------------------------------------------------------------------------------------------------------
// The steps' effects.

/**
 * `order`: as of the request (its record position bounds the pool rows and the live version; its working day is
 * `asOf`), with the current rolling window and golden set. For each kind of `gateKinds`, the pool in the window (a
 * golden job is dropped from every pool but its golden kind's), the golden entries of that kind with their known
 * answers, the version's examples left out (`gateOrder`). `misassignedGolden` counts the golden receipts of that kind
 * in its order whose derived kind is another (REQ-543).
 */
export const order = (ctx: PromotionContext) =>
  Effect.gen(function* () {
    const pack = yield* Pack;
    const settings = yield* Settings;
    const request = yield* requestOf(ctx.promotionId);
    if (Option.isNone(request)) return yield* new PromotionNotRequested();
    const { position, workingDay } = request.value;
    const liveVersion = yield* liveVersionBelow(position);
    const values = yield* settings.values;
    const window = { asOf: workingDay, windowDays: values.rollingWindowDays };
    const examples = (yield* settings.bundleVersion(ctx.bundleVersionId)).bundle.examples.map((e) => e.jobId);

    const goldenKindOf = new Map<string, Kind>();
    const golden: Array<GoldenEntry> = [];
    for (const entry of goldenAnswersOf(pack, values.goldenSet)) {
      if (goldenKindOf.has(entry.jobId)) continue;
      goldenKindOf.set(entry.jobId, entry.kind);
      golden.push(entry);
    }
    const pool = yield* judgedPoolAsOf({ ...window, upToPosition: position });
    const facts = yield* goldenFactsOf([...goldenKindOf.keys()], position);

    const kinds = gateKinds(
      [...new Set(pool.map((row) => row.kind))],
      golden.map((entry) => entry.kind),
    );
    const ordered: Array<OrderResult["kinds"][number]> = [];
    for (const kind of kinds) {
      const poolOfKind = pool
        .filter((row) => row.kind === kind && (goldenKindOf.get(row.jobId) ?? kind) === kind)
        .map(({ jobId, verdict, judgedDay }): GateReceipt<string> => ({ jobId, verdict, judgedDay }));
      const receipts = gateOrder(pack, poolOfKind, goldenEntriesOf(golden, kind, facts, window), examples);
      if (receipts.length === 0) continue;
      const misassignedGolden = receipts.filter((receipt) => {
        const derived = facts.derivedKind.get(receipt.jobId);
        return goldenKindOf.get(receipt.jobId) === kind && derived !== undefined && derived !== kind;
      }).length;
      ordered.push({ kind, misassignedGolden, receipts });
    }
    return { liveVersion, kinds: ordered } satisfies OrderResult;
  });

/** The receipts batch `n` covers for each kind: the slice [n·B, (n+1)·B) of its order. */
const sliceOf = (receipts: ReadonlyArray<OrderResult["kinds"][number]["receipts"][number]>, n: number, size: number) =>
  receipts.slice(n * size, (n + 1) * size);

/** The jobs of batch `n`: the open kinds' slices, each job once. */
export const batchJobs = (
  ordered: OrderResult,
  statuses: ReadonlyArray<KindStatus>,
  n: number,
  size: number,
): ReadonlyArray<JobId> => {
  const open = new Set(statuses.filter((s) => s.status === "open").map((s) => s.kind));
  const ids = ordered.kinds
    .filter((k) => open.has(k.kind))
    .flatMap((k) => sliceOf(k.receipts, n, size).map((r) => r.jobId));
  return [...new Set(ids)];
};

/** The replay definition `promotion@1` starts: only its `execute`, with `{ discard: true }`. */
export interface ReplayStarter {
  readonly execute: (
    payload: {
      readonly caller: { readonly _tag: "Promotion"; readonly promotionId: PromotionId };
      readonly jobId: JobId;
      readonly bundleVersionId: BundleVersionId;
    },
    options: { readonly discard: true },
  ) => Effect.Effect<string, unknown, WorkflowEngine.WorkflowEngine>;
}

/**
 * `batch/<n>/start`: for each job, starts the new version's replay and, where no reusable live result exists, the
 * live version's, both with this promotion as the caller, never waiting (INV-4). A rerun starts the same executions
 * again: each is keyed by caller, job and version, so it is the same execution. Returns how many starts it made.
 */
export const startBatch = (
  replay: ReplayStarter,
  ctx: PromotionContext,
  liveVersion: BundleVersionId,
  jobIds: ReadonlyArray<JobId>,
) =>
  Effect.gen(function* () {
    const { live } = resultsOf(ctx, liveVersion, yield* replayRowsOf(jobIds));
    const caller = { _tag: "Promotion", promotionId: ctx.promotionId } as const;
    let started = 0;
    for (const jobId of jobIds) {
      yield* replay.execute({ caller, jobId, bundleVersionId: ctx.bundleVersionId }, { discard: true });
      started++;
      if (live.has(jobId)) continue;
      yield* replay.execute({ caller, jobId, bundleVersionId: liveVersion }, { discard: true });
      started++;
    }
    return started;
  });

/** How many results of these jobs are missing: the new version's, plus the live version's. */
export const missingOf = (ctx: PromotionContext, liveVersion: BundleVersionId, jobIds: ReadonlyArray<JobId>) =>
  Effect.gen(function* () {
    const { fresh, live } = resultsOf(ctx, liveVersion, yield* replayRowsOf(jobIds));
    return jobIds.filter((id) => !fresh.has(id)).length + jobIds.filter((id) => !live.has(id)).length;
  });

/** A kind's entry of `GateComputed`, from its status. Failed is `passed: false, notEnoughEvidence: false`. */
const entryOf = (status: KindStatus, misassignedGolden: number): GateComputed["kinds"][number] => ({
  kind: status.kind,
  ...(status.look === undefined ? {} : { look: status.look }),
  countedErrors: status.countedErrors,
  passed: status.status === "passed",
  notEnoughEvidence: status.status !== "passed" && status.status !== "failed",
  misassignedGolden,
});

/** Appends one `GateComputed` under the step's key. A repeat stores nothing. */
const appendGate = (ctx: PromotionContext, stepName: string, missingResults: number, entries: GateComputed["kinds"]) =>
  Effect.gen(function* () {
    const event: GateComputed = { _tag: "GateComputed", promotionId: ctx.promotionId, missingResults, kinds: entries };
    yield* (yield* Record).append({
      event: event as PackEvent,
      key: { executionId: ctx.executionId, stepName },
    });
  });

/**
 * `batch/<n>/gate`: the gate of each open kind over the receipts started so far (its first (n+1)·B), with this
 * promotion's new-version results and the live results. A kind stops on passed, failed, an exhausted order, or a
 * walk shorter than the receipts started (a result missing after the poll limit). A stopped kind keeps its earlier
 * answer, whatever result arrives later (REQ-390). Appends `GateComputed` with every kind and this batch's missing
 * results (REQ-539), keyed by the step. Returns the statuses.
 *
 * A rerun (a second engine build) finds its own `GateComputed` first and computes again from the results recorded
 * before it, so it returns the statuses that event recorded, however many results arrived since, and appends nothing.
 */
export const gateBatch = (
  ctx: PromotionContext,
  ordered: OrderResult,
  statuses: ReadonlyArray<KindStatus>,
  n: number,
  size: number,
  stepName: string,
) =>
  Effect.gen(function* () {
    const pack = yield* Pack;
    const stored = yield* storedGatePosition(ctx, stepName);
    const batch = batchJobs(ordered, statuses, n, size);
    const started = new Map(ordered.kinds.map((k) => [k.kind, k.receipts.slice(0, (n + 1) * size)]));
    const allStarted = [...new Set([...started.values()].flat().map((r) => r.jobId))];
    const { fresh, live } = resultsOf(ctx, ordered.liveVersion, yield* replayRowsOf(allStarted, stored));
    const replays: Array<GateReplay<string>> = [
      ...[...fresh].map(([jobId, result]) => ({
        jobId: JobId.make(jobId),
        bundleVersionId: ctx.bundleVersionId,
        result,
      })),
      ...[...live].map(([jobId, result]) => ({
        jobId: JobId.make(jobId),
        bundleVersionId: ordered.liveVersion,
        result,
      })),
    ];
    const next = statuses.map((status): KindStatus => {
      if (status.status !== "open") return status;
      const kindOrder = ordered.kinds.find((k) => k.kind === status.kind);
      const receipts = started.get(status.kind) ?? [];
      const ids = new Set<string>(receipts.map((r) => r.jobId));
      const answer = gate(
        pack,
        { version: ctx.bundleVersionId, liveVersion: ordered.liveVersion },
        receipts,
        replays.filter((replay) => ids.has(replay.jobId)),
      );
      const base = { kind: status.kind, countedErrors: answer.countedErrors };
      if (answer._tag === "Passed") return { ...base, status: "passed", look: answer.look };
      if (answer._tag === "Failed") return { ...base, status: "failed" };
      if (answer.walked.length === (kindOrder?.receipts.length ?? 0)) return { ...base, status: "exhausted" };
      if (answer.walked.length < receipts.length) return { ...base, status: "missing" };
      return { ...base, status: "open" };
    });
    if (stored !== undefined) return next;
    const missing = batch.filter((id) => !fresh.has(id)).length + batch.filter((id) => !live.has(id)).length;
    yield* appendGate(ctx, stepName, missing, entriesOf(ordered, next));
    return next;
  });

/** The record position of the `GateComputed` this step already appended in this execution, if any. */
const storedGatePosition = (ctx: PromotionContext, stepName: string) =>
  unavailable(
    Effect.gen(function* () {
      const db = yield* Db;
      const [row] = yield* db
        .select({ position: events.position })
        .from(events)
        .where(
          and(eq(events.executionId, ctx.executionId), eq(events.stepName, stepName), eq(events.type, "GateComputed")),
        )
        .limit(1);
      return row?.position;
    }),
  );

/** Every kind's `GateComputed` entry, with its misassigned golden count from the order. */
const entriesOf = (ordered: OrderResult, statuses: ReadonlyArray<KindStatus>) =>
  statuses.map((status) => entryOf(status, ordered.kinds.find((k) => k.kind === status.kind)?.misassignedGolden ?? 0));

/** The step's own events in this execution. */
const ownTypes = (ctx: PromotionContext, stepName: string) =>
  unavailable(
    Effect.gen(function* () {
      const db = yield* Db;
      const rows = yield* db
        .select({ type: events.type })
        .from(events)
        .where(and(eq(events.executionId, ctx.executionId), eq(events.stepName, stepName)));
      return rows.map((row) => row.type);
    }),
  );

/** Appends `PromotionRefused` under the step's key. */
const refuse = (ctx: PromotionContext, stepName: string, reason: PromotionRefused["reason"]) =>
  Effect.gen(function* () {
    const event: PromotionRefused = { _tag: "PromotionRefused", promotionId: ctx.promotionId, reason };
    yield* (yield* Record).append({ event: event as PackEvent, key: { executionId: ctx.executionId, stepName } });
    return "refused" as const;
  });

/**
 * `decide`: no kind passed, `PromotionRefused no-kind-passed`; more passed kinds than the cap on earned kinds,
 * `earned-kinds-cap` (REQ-197); otherwise the promotion awaits its signature. A rerun finds its own refusal.
 */
export const decide = (ctx: PromotionContext, statuses: ReadonlyArray<KindStatus>) =>
  Effect.gen(function* () {
    if ((yield* ownTypes(ctx, decideStep)).includes("PromotionRefused")) return "refused" as const;
    const passed = statuses.filter((s) => s.status === "passed").length;
    if (passed === 0) return yield* refuse(ctx, decideStep, "no-kind-passed");
    const { earnedKindsCap } = yield* (yield* Settings).values;
    if (capRefuses(passed, earnedKindsCap)) return yield* refuse(ctx, decideStep, "earned-kinds-cap");
    return "await" as const;
  });

/** `gate/final`: the final `GateComputed`, every kind's answer; no batch, so no missing result. */
export const finalGate = (ctx: PromotionContext, ordered: OrderResult, statuses: ReadonlyArray<KindStatus>) =>
  appendGate(ctx, finalGateStep, 0, entriesOf(ordered, statuses));

/**
 * `commit`: loads the review the signature named and verifies it: it exists, approves, has subject `StudentVersion`
 * with this promotion's id, a person as reviewer, and the version's publisher (a user) as producer (REQ-194, AD-11).
 * Otherwise `PromotionRefused signature-refused`. Else, in ONE transaction, the keyed `PromotionSigned` with the
 * passed kinds and, if this call appended it, the `settings.promotions` row; Record's append nests as a savepoint. A
 * rerun finds its own event.
 */
export const commit = (ctx: PromotionContext, reviewId: string, statuses: ReadonlyArray<KindStatus>) =>
  Effect.gen(function* () {
    const own = yield* ownTypes(ctx, commitStep);
    if (own.includes("PromotionSigned")) return "signed" as const;
    if (own.includes("PromotionRefused")) return "refused" as const;
    const id = ReviewId.make(reviewId);
    const review = yield* (yield* Reviews).byId(id);
    const publisher = yield* publisherOf(ctx.bundleVersionId);
    const verified = Option.isSome(review) && Option.isSome(publisher) ? review.value : undefined;
    if (
      verified === undefined ||
      !verified.approve ||
      verified.subject._tag !== "StudentVersion" ||
      verified.subject.promotionId !== ctx.promotionId ||
      verified.reviewer._tag !== "User" ||
      verified.producer._tag !== "User" ||
      verified.producer.userId !== Option.getOrUndefined(publisher)
    ) {
      return yield* refuse(ctx, commitStep, "signature-refused");
    }
    const kinds = statuses.filter((s) => s.status === "passed").map((s) => s.kind);
    const event: PromotionSigned = {
      _tag: "PromotionSigned",
      promotionId: ctx.promotionId,
      bundleVersionId: ctx.bundleVersionId,
      kinds,
      reviewId: id,
      signer: UserId.make(verified.reviewer.userId),
    };
    const db = yield* Db;
    const record = yield* Record;
    yield* narrow(
      db.transaction(() =>
        Effect.gen(function* () {
          const { appended } = yield* record.append({
            event: event as PackEvent,
            key: { executionId: ctx.executionId, stepName: commitStep },
          });
          if (!appended) return;
          yield* db
            .insert(promotions)
            .values({ id: ctx.promotionId, bundleVersionId: ctx.bundleVersionId, kinds: [...kinds], reviewId: id });
        }),
      ),
    );
    return "signed" as const;
  });
