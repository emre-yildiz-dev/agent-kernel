/**
 * The `memory` export (story 58, REQ-226, REQ-296, REQ-227, REQ-330, REQ-532, REQ-218, REQ-225, AD-12, AD-16, AD-17):
 * the precedent layer as finance and the operator read it. It writes nothing.
 *
 * - `precedents`: the precedents live in the newest memory version (no retiring version), each with the version that
 *   added it and its approving review (producer: the proposing run; reviewer: the principal or rule).
 * - `capacity`: one row per kind with live entries or a listed pending proposal: the kind's live entries, merged ones
 *   included, against the `precedentCapacity` setting, both counted.
 * - `versions`: every memory version by number. `merges`: every committed merge (story 59) with its kind, its merged
 *   entry, statement by statement with its source ids, its approving review, its replay result (`DistillationReplayed`'s
 *   cases and changed cases, counted) and, once a later merge retired the merged entry, the retiring version.
 *   `archive`: the originals a merge retired, each naming its merge. This builder is the only reader of the `archive`
 *   schema under `packages/kernel/src`; no agent input is built from it (AD-12).
 * - `pendingMerges` (story 59): the distillations waiting for a person's review (an outcome changed on replay, neither
 *   committed nor abandoned), each with its kind and the entry its distiller run proposed. An operator sees every one.
 *   Finance sees one only when every source's job passes the test of a proposal below (AD-16): a source precedent's
 *   proposal names the job; a source that is itself a merged entry passes; a source not found withholds the merge.
 * - `proposals`: the proposals with no review. An operator sees every one at once. Finance sees one only once the draw
 *   that considered its source job exists and the job is not in finance's queue or already judged (AD-16): its job's
 *   `DecisionIssued` position is at most some `QueueDrawn.recordPosition` (the position `readRange` read up to), and
 *   the job is in no `projection.queue` row or carries a `VerdictReceived`. A job with no `DecisionIssued` is withheld.
 * - `handedInput`: for an operator whose params name `{ runId }`, the identity and input that run's `RunStarted`
 *   recorded; an unknown run is `NotVisible`. Finance's params are never read, so the key never appears and a run id
 *   tells finance nothing.
 */
import { Db } from "@kernel/db/Db";
import { archivePrecedents } from "@kernel/db/schema/archive";
import {
  memoryMerges,
  memoryPrecedents,
  memoryProposals,
  memoryReviews,
  memoryVersions,
} from "@kernel/db/schema/memory";
import { queue } from "@kernel/db/schema/projection";
import { events } from "@kernel/db/schema/record";
import type { Principal } from "@kernel/domain/api/session";
import { DistillationReplayed } from "@kernel/domain/events/distillation";
import { runStartedOf } from "@kernel/domain/events/runs";
import { RunId } from "@kernel/domain/ids";
import {
  ArchivedPrecedent,
  type MemoryCapacity,
  type MemoryExport,
  MemoryMerge,
  MemoryPrecedent,
  MemoryProposal,
  MemoryReview,
  MemoryVersion,
  PendingMerge,
} from "@kernel/domain/messages/out/exports/memory";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { DateTime, Effect, Option, Schema } from "effect";
import { distillationFactsOn, distillerRunOn, mergedEntryOf } from "../memory/merges.js";
import { precedentCapacity } from "../memory/proposals.js";
import { producerOfKey, reviewerOfKey } from "../memory/Reviews.js";
import { Pack } from "../pack.js";
import { unavailable } from "../record/errors.js";
import { NotVisible } from "./errors.js";
import { judgedOf } from "./financeQueue.js";

const MemoryParams = Schema.Struct({ runId: Schema.optionalKey(RunId) });
const decodeParams = Schema.decodeUnknownEffect(MemoryParams);

// Every row maps back only through its export Schema; a row that does not is `RecordUnavailable`.
const decodePrecedent = Schema.decodeUnknownEffect(MemoryPrecedent);
const decodeReview = Schema.decodeUnknownEffect(MemoryReview);
const decodeVersion = Schema.decodeUnknownEffect(MemoryVersion);
const decodeMerge = Schema.decodeUnknownEffect(MemoryMerge);
const decodeProposal = Schema.decodeUnknownEffect(MemoryProposal);
const decodeArchived = Schema.decodeUnknownEffect(ArchivedPrecedent);
const decodePending = Schema.decodeUnknownEffect(PendingMerge);
const decodeReplayed = Schema.decodeUnknownEffect(Schema.toCodecJson(DistillationReplayed));

const counted = (value: number) => ({ value, label: "counted" }) as const;

/**
 * The pending proposals finance may see (AD-16): each source job's `DecisionIssued` lies at or before the newest
 * draw's `recordPosition`, and the job is not in the queue or is judged.
 */
const visibleToFinance = (pending: ReadonlyArray<{ readonly id: string; readonly jobId: string }>) =>
  Effect.gen(function* () {
    if (pending.length === 0) return new Set<string>();
    const db = yield* Db;
    const jobIds = [...new Set(pending.map((p) => p.jobId))];
    const [drawn] = yield* db
      .select({ to: sql<string | number | null>`max((${events.payload}->>'recordPosition')::bigint)` })
      .from(events)
      .where(eq(events.type, "QueueDrawn"));
    const consideredTo = drawn?.to == null ? -1 : Number(drawn.to);
    const decided = yield* db
      .select({ jobId: events.jobId, position: events.position })
      .from(events)
      .where(and(eq(events.type, "DecisionIssued"), inArray(events.jobId, jobIds)));
    const decisionAt = new Map(decided.flatMap((row) => (row.jobId === null ? [] : [[row.jobId, row.position]])));
    const queued = new Set(
      (yield* db.selectDistinct({ jobId: queue.jobId }).from(queue).where(inArray(queue.jobId, jobIds))).map(
        (row) => row.jobId,
      ),
    );
    const judged = yield* judgedOf(jobIds);
    const shown = new Set<string>();
    for (const proposal of pending) {
      const at = decisionAt.get(proposal.jobId);
      if (at === undefined || at > consideredTo) continue;
      if (queued.has(proposal.jobId) && !judged.has(proposal.jobId)) continue;
      shown.add(proposal.id);
    }
    return shown;
  });

/**
 * The merges waiting for a person's review, with their entries; for finance, only those whose every source's job passes
 * `visibleToFinance` (a source that is itself a merged entry passes, a source not found withholds the merge).
 */
const pendingMergesFor = (operator: boolean) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const waiting = yield* db
      .select({ id: sql<string>`${events.payload}->>'distillationId'` })
      .from(events)
      .where(
        and(
          eq(events.type, "DistillationReplayed"),
          sql`(${events.payload}->>'outcomeChanged')::boolean`,
          sql`NOT EXISTS (SELECT 1 FROM ${events} AS ended WHERE ended.type IN ('MergeCommitted', 'DistillationAbandoned') AND ended.payload->>'distillationId' = ${events.payload}->>'distillationId')`,
        ),
      )
      .orderBy(asc(events.position));
    const found: Array<{ readonly distillationId: string; readonly kind: string; readonly entry: unknown }> = [];
    const sources: Array<{ readonly id: string; readonly distillationId: string; readonly precedentId: string }> = [];
    for (const { id } of waiting) {
      const facts = yield* distillationFactsOn(db, id);
      if (facts.started === undefined || facts.cited === undefined) continue;
      const run = yield* distillerRunOn(db, facts.cited.runId);
      if (Option.isNone(run) || run.value.proposal === undefined) continue;
      const entry = mergedEntryOf(run.value.proposal);
      if (Option.isNone(entry)) continue;
      found.push({ distillationId: id, kind: facts.started.event.kind, entry: entry.value });
      for (const precedentId of run.value.precedentIds) {
        sources.push({ id: `${id}/${precedentId}`, distillationId: id, precedentId });
      }
    }
    let shown = new Set(found.map((merge) => merge.distillationId));
    if (!operator && found.length > 0) {
      const precedentIds = [...new Set(sources.map((source) => source.precedentId))];
      const rows =
        precedentIds.length === 0
          ? []
          : yield* db
              .select({
                id: memoryPrecedents.id,
                reviewSubject: memoryPrecedents.reviewSubject,
                jobId: memoryProposals.jobId,
              })
              .from(memoryPrecedents)
              .leftJoin(memoryProposals, eq(memoryProposals.id, memoryPrecedents.sourceId))
              .where(inArray(memoryPrecedents.id, precedentIds));
      const byId = new Map(rows.map((row) => [row.id, row]));
      const withJob: Array<{ readonly id: string; readonly jobId: string }> = [];
      const withheld = new Set<string>();
      for (const source of sources) {
        const row = byId.get(source.precedentId);
        if (row === undefined) withheld.add(source.distillationId);
        else if (row.reviewSubject === "merge") continue;
        else if (row.jobId === null) withheld.add(source.distillationId);
        else withJob.push({ id: source.id, jobId: row.jobId });
      }
      const visible = yield* visibleToFinance(withJob);
      for (const source of withJob) {
        if (!visible.has(source.id)) withheld.add(source.id.slice(0, source.id.indexOf("/")));
      }
      shown = new Set([...shown].filter((id) => !withheld.has(id)));
    }
    return yield* Effect.forEach(
      found.filter((merge) => shown.has(merge.distillationId)),
      (merge) => decodePending(merge),
    );
  });

/** The identity and input a run was handed, as its `RunStarted` recorded it, or `NotVisible`. */
const handedInputOf = (runId: RunId) =>
  Effect.gen(function* () {
    const pack = yield* Pack;
    const db = yield* Db;
    const rows = yield* unavailable(
      db
        .select({ payload: events.payload })
        .from(events)
        .where(and(eq(events.type, "RunStarted"), sql`${events.payload}->>'runId' = ${runId}`))
        .limit(1),
    );
    const row = rows[0];
    if (row === undefined) return yield* new NotVisible();
    // A documented narrowing: a pack's Schemas need no services.
    const decode = Schema.decodeUnknownEffect(
      Schema.toCodecJson(runStartedOf(pack)) as unknown as Schema.ConstraintCodec<
        { readonly identity: string; readonly input: unknown },
        unknown
      >,
    );
    const started = yield* unavailable(decode(row.payload));
    return { identity: started.identity, input: started.input };
  });

/** The `memory` export, for an operator or finance. */
export const memoryExport = (principal: Principal, params?: unknown) =>
  Effect.gen(function* () {
    const operator = principal.role === "operator";
    // Finance's params are never read: a run id must not tell finance whether that run exists.
    const runId = operator
      ? (yield* Effect.mapError(decodeParams(params ?? {}), () => new NotVisible())).runId
      : undefined;
    const handedInput = runId === undefined ? undefined : yield* handedInputOf(runId);

    const body = yield* unavailable(
      Effect.gen(function* () {
        const db = yield* Db;
        const versionRows = yield* db.select().from(memoryVersions).orderBy(asc(memoryVersions.number));
        const versions = yield* Effect.forEach(versionRows, (row) =>
          decodeVersion({
            memoryVersionId: row.id,
            number: counted(row.number),
            at: DateTime.fromDateUnsafe(row.createdAt),
          }),
        );

        const live = yield* db
          .select()
          .from(memoryPrecedents)
          .where(isNull(memoryPrecedents.retiredVersionId))
          .orderBy(asc(memoryPrecedents.committedAt), asc(memoryPrecedents.id));
        const ownPrecedents = live.filter((row) => row.reviewSubject === "precedent");
        const reviewRows =
          ownPrecedents.length === 0
            ? []
            : yield* db
                .select()
                .from(memoryReviews)
                .where(
                  inArray(
                    memoryReviews.id,
                    ownPrecedents.map((row) => row.reviewId),
                  ),
                );
        const reviewById = new Map(reviewRows.map((row) => [row.id, row]));
        const precedents = yield* Effect.forEach(ownPrecedents, (row) =>
          Effect.gen(function* () {
            const review = reviewById.get(row.reviewId);
            if (review === undefined) return yield* Effect.fail("missing review");
            const content = row.content as { readonly policyRef?: unknown; readonly ruling?: unknown };
            return yield* decodePrecedent({
              precedentId: row.id,
              kind: row.kind,
              memoryVersionId: row.versionId,
              precedent: { policyRef: content.policyRef, ruling: content.ruling },
              review: yield* decodeReview({
                reviewId: review.id,
                producer: producerOfKey(review.producer),
                reviewer: reviewerOfKey(review.reviewer),
              }),
            });
          }),
        );

        const mergeRows = yield* db
          .select({
            id: memoryMerges.id,
            kind: memoryMerges.kind,
            versionId: memoryMerges.versionId,
            content: memoryPrecedents.content,
            retiredVersionId: memoryPrecedents.retiredVersionId,
            reviewId: memoryReviews.id,
            producer: memoryReviews.producer,
            reviewer: memoryReviews.reviewer,
          })
          .from(memoryMerges)
          .innerJoin(
            memoryPrecedents,
            and(eq(memoryPrecedents.sourceId, memoryMerges.id), eq(memoryPrecedents.reviewSubject, "merge")),
          )
          .innerJoin(memoryReviews, eq(memoryReviews.id, memoryMerges.reviewId))
          .orderBy(asc(memoryMerges.committedAt), asc(memoryMerges.id));
        const replayedRows =
          mergeRows.length === 0
            ? []
            : yield* db
                .select({ payload: events.payload })
                .from(events)
                .where(
                  and(
                    eq(events.type, "DistillationReplayed"),
                    inArray(
                      sql`${events.payload}->>'distillationId'`,
                      mergeRows.map((row) => row.id),
                    ),
                  ),
                )
                .orderBy(asc(events.position));
        const replayOf = new Map<string, DistillationReplayed>();
        for (const row of replayedRows) {
          const event = yield* decodeReplayed(row.payload);
          if (!replayOf.has(event.distillationId)) replayOf.set(event.distillationId, event);
        }
        const merges = yield* Effect.forEach(mergeRows, (row) =>
          Effect.gen(function* () {
            const content = row.content as {
              readonly statements?: ReadonlyArray<{ readonly [key: string]: unknown }>;
            };
            const replay = replayOf.get(row.id);
            if (replay === undefined) return yield* Effect.fail("missing replay");
            return yield* decodeMerge({
              distillationId: row.id,
              kind: row.kind,
              memoryVersionId: row.versionId,
              entry: {
                statements: (content.statements ?? []).map((s) => ({ text: s.text, sourceIds: s.sourceIds })),
              },
              review: yield* decodeReview({
                reviewId: row.reviewId,
                producer: producerOfKey(row.producer),
                reviewer: reviewerOfKey(row.reviewer),
              }),
              replay: { cases: counted(replay.cases), changedCases: counted(replay.changedCases) },
              ...(row.retiredVersionId === null ? {} : { retiredMemoryVersionId: row.retiredVersionId }),
            });
          }),
        );

        const pendingMerges = yield* pendingMergesFor(operator);

        const archivedRows = yield* db
          .select()
          .from(archivePrecedents)
          .orderBy(asc(archivePrecedents.archivedAt), asc(archivePrecedents.id));
        const archive = yield* Effect.forEach(archivedRows, (row) => {
          const content = row.content as { readonly policyRef?: unknown; readonly ruling?: unknown };
          return decodeArchived({
            precedentId: row.id,
            kind: row.kind,
            precedent: { policyRef: content.policyRef, ruling: content.ruling },
            mergeId: row.mergeId,
            memoryVersionId: row.versionId,
          });
        });

        const pending = yield* db
          .select({
            id: memoryProposals.id,
            kind: memoryProposals.kind,
            jobId: memoryProposals.jobId,
            content: memoryProposals.content,
          })
          .from(memoryProposals)
          .leftJoin(
            memoryReviews,
            and(eq(memoryReviews.subject, "precedent"), eq(memoryReviews.subjectId, memoryProposals.id)),
          )
          .where(isNull(memoryReviews.id))
          .orderBy(asc(memoryProposals.proposedAt), asc(memoryProposals.id));
        const shown = operator ? new Set(pending.map((p) => p.id)) : yield* visibleToFinance(pending);
        const proposals = yield* Effect.forEach(
          pending.filter((p) => shown.has(p.id)),
          (row) => {
            const content = row.content as { readonly policyRef?: unknown; readonly ruling?: unknown };
            return decodeProposal({
              proposalId: row.id,
              kind: row.kind,
              precedent: { policyRef: content.policyRef, ruling: content.ruling },
            });
          },
        );

        // One row per kind with live entries or a listed proposal: finance never learns a withheld proposal's kind.
        const kinds = [...new Set([...live.map((row) => row.kind), ...proposals.map((p) => p.kind)])].sort();
        const limit = yield* precedentCapacity(db);
        // `used` counts the live rows read above, so it agrees with the rows this export lists.
        const usedByKind = new Map<string, number>();
        for (const row of live) usedByKind.set(row.kind, (usedByKind.get(row.kind) ?? 0) + 1);
        const capacity: ReadonlyArray<MemoryCapacity> = kinds.map((kind) => ({
          kind: kind as MemoryCapacity["kind"],
          used: counted(usedByKind.get(kind) ?? 0),
          limit: counted(limit),
        }));

        return { precedents, capacity, versions, merges, pendingMerges, proposals, archive };
      }),
    );

    const value: MemoryExport = {
      _tag: "memory",
      precedents: body.precedents,
      capacity: body.capacity,
      versions: body.versions,
      merges: body.merges,
      pendingMerges: body.pendingMerges,
      proposals: body.proposals,
      archive: body.archive,
      ...(handedInput === undefined ? {} : { handedInput: handedInput as MemoryExport["handedInput"] & object }),
    };
    return value;
  });
