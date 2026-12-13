/**
 * Distillation events (story 4; written by story 59). Originals move to the archive when a merge commits (AD-12).
 *
 * A passed `CitationChecked` names the candidate memory version: an id with no `memory.versions` row, which Memory
 * resolves from the record as the base version with the merged entry in place of its originals (story 59, REQ-221).
 */
import { Schema } from "effect";
import { DistillationId, MemoryVersionId, PrecedentId, ReviewId, RunId } from "../ids.js";
import { NonNegativeInt } from "../numbers.js";
import { Kind } from "../vocabulary.js";

export const DistillationStarted = Schema.TaggedStruct("DistillationStarted", {
  distillationId: DistillationId,
  kind: Kind,
  memoryVersionId: MemoryVersionId,
});
export type DistillationStarted = typeof DistillationStarted.Type;

export const CitationChecked = Schema.TaggedStruct("CitationChecked", {
  distillationId: DistillationId,
  runId: RunId,
  passed: Schema.Boolean,
  /** Set when the check passed: the candidate memory version the replays read. */
  candidateMemoryVersionId: Schema.optionalKey(MemoryVersionId),
});
export type CitationChecked = typeof CitationChecked.Type;

export const DistillationReplayed = Schema.TaggedStruct("DistillationReplayed", {
  distillationId: DistillationId,
  candidateMemoryVersionId: MemoryVersionId,
  outcomeChanged: Schema.Boolean,
  /** The judged cases replayed against the candidate, and how many of them changed outcome. */
  cases: NonNegativeInt,
  changedCases: NonNegativeInt,
});
export type DistillationReplayed = typeof DistillationReplayed.Type;

/** A review is needed only when an outcome changed on replay. */
export const MergeCommitted = Schema.TaggedStruct("MergeCommitted", {
  distillationId: DistillationId,
  memoryVersionId: MemoryVersionId,
  reviewId: Schema.optionalKey(ReviewId),
  archivedPrecedentIds: Schema.NonEmptyArray(PrecedentId),
});
export type MergeCommitted = typeof MergeCommitted.Type;

export const DistillationAbandoned = Schema.TaggedStruct("DistillationAbandoned", {
  distillationId: DistillationId,
  trigger: Schema.Literals([
    "malformed-output",
    "citation-failed",
    "review-refused",
    "stopped-on-budget",
    "declined",
    "call-failed",
    "layer-changed",
    "step-failed",
  ]),
});
export type DistillationAbandoned = typeof DistillationAbandoned.Type;

export const distillationEvents = [
  DistillationStarted,
  CitationChecked,
  DistillationReplayed,
  MergeCommitted,
  DistillationAbandoned,
] as const;
