/**
 * The `memory` export (stories 18 and 58, capability map 8, AD-12, AD-16): precedents by kind against capacity, each
 * with the review that approved it; memory versions; merges with their statement-to-source trace; the archive; open
 * proposals; and, for an operator who names a run, the input that run was handed, as its `RunStarted` recorded it.
 *
 * The export and every struct of it refuse a key they do not name, so the Outbox cannot leak one (finance reads this
 * export). `handedInput` is the operator's alone: finance's export never carries the key.
 */
import { Schema } from "effect";
import { ReviewRecorded } from "../../../events/memory.js";
import { runStartedOf } from "../../../events/runs.js";
import { DistillationId, MemoryVersionId, PrecedentId, ProposalId, ReviewId } from "../../../ids.js";
import { LabelledCount } from "../../../numbers.js";
import type { DomainPack } from "../../../pack.js";
import { MergedEntry, Precedent } from "../../../proposals.js";
import { Kind } from "../../../vocabulary.js";
import { closed, closedTagged } from "../closed.js";

/** The approving review of a precedent: its producer (the proposing run) and its reviewer, as the event names them. */
export const MemoryReview = closed({
  reviewId: ReviewId,
  producer: ReviewRecorded.fields.producer,
  reviewer: ReviewRecorded.fields.reviewer,
});
export type MemoryReview = typeof MemoryReview.Type;

/** A precedent live in the newest memory version, with the version that added it and its approving review. */
export const MemoryPrecedent = closed({
  precedentId: PrecedentId,
  kind: Kind,
  memoryVersionId: MemoryVersionId,
  precedent: Precedent,
  review: MemoryReview,
});
export type MemoryPrecedent = typeof MemoryPrecedent.Type;

/** A kind's live entries in the newest memory version against the `precedentCapacity` setting. */
export const MemoryCapacity = closed({ kind: Kind, used: LabelledCount, limit: LabelledCount });
export type MemoryCapacity = typeof MemoryCapacity.Type;

/**
 * A memory version: its consecutive number from 1, and when it was made. The number counts the commits to memory, so
 * it carries the label `counted` like every number of an export (AD-9).
 */
export const MemoryVersion = closed({
  memoryVersionId: MemoryVersionId,
  number: LabelledCount,
  at: Schema.DateTimeUtc,
});
export type MemoryVersion = typeof MemoryVersion.Type;

/**
 * A committed merge (story 59, REQ-226): its kind, the merged entry (each statement with the ids of the originals it
 * came from), its approving review (finance's, or the kernel rule `replay-unchanged` with the distiller run as
 * producer), the replay's result (cases replayed against the candidate and how many changed outcome, counted), and,
 * once a later merge retired the merged entry, the version that retired it: a retired merge is told apart from a live
 * one by this key alone.
 */
export const MemoryMerge = closed({
  distillationId: DistillationId,
  kind: Kind,
  memoryVersionId: MemoryVersionId,
  entry: MergedEntry,
  review: MemoryReview,
  replay: closed({ cases: LabelledCount, changedCases: LabelledCount }),
  retiredMemoryVersionId: Schema.optionalKey(MemoryVersionId),
});
export type MemoryMerge = typeof MemoryMerge.Type;

/** A merge the distiller proposed that awaits a person's review (an outcome changed on replay). */
export const PendingMerge = closed({ distillationId: DistillationId, kind: Kind, entry: MergedEntry });
export type PendingMerge = typeof PendingMerge.Type;

/** No job id: finance reads memory, and a job id would join the ruling to a row of its blind queue (AD-16). */
export const MemoryProposal = closed({ proposalId: ProposalId, kind: Kind, precedent: Precedent });
export type MemoryProposal = typeof MemoryProposal.Type;

/** An original a merge retired: the merge that replaced it, and the version it was committed in. */
export const ArchivedPrecedent = closed({
  precedentId: PrecedentId,
  kind: Kind,
  precedent: Precedent,
  mergeId: DistillationId,
  memoryVersionId: MemoryVersionId,
});
export type ArchivedPrecedent = typeof ArchivedPrecedent.Type;

/**
 * The input one run was handed, as its `RunStarted` recorded it: one member per identity of `runStartedOf`, so the
 * identity's name decides which input Schema applies.
 */
export const handedInputOf = <P extends DomainPack>(pack: P) => {
  const [extraction, decision, distiller, analyst] = runStartedOf(pack).members;
  return Schema.Union([
    closed({ identity: extraction.fields.identity, input: extraction.fields.input }),
    closed({ identity: decision.fields.identity, input: decision.fields.input }),
    closed({ identity: distiller.fields.identity, input: distiller.fields.input }),
    closed({ identity: analyst.fields.identity, input: analyst.fields.input }),
  ]);
};

export const memoryExportOf = <P extends DomainPack>(pack: P) =>
  closedTagged("memory", {
    precedents: Schema.Array(MemoryPrecedent),
    capacity: Schema.Array(MemoryCapacity),
    versions: Schema.Array(MemoryVersion),
    merges: Schema.Array(MemoryMerge),
    pendingMerges: Schema.Array(PendingMerge),
    proposals: Schema.Array(MemoryProposal),
    archive: Schema.Array(ArchivedPrecedent),
    /** The operator's alone, when the read names a run. */
    handedInput: Schema.optionalKey(handedInputOf(pack)),
  });
export type MemoryExport = ReturnType<typeof memoryExportOf<DomainPack>>["Type"];
