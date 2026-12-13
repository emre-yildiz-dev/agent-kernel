/**
 * Memory events (story 4; written by stories 57 and 75): a proposed precedent, a review, a committed precedent.
 * The reviewer is the principal or a named kernel rule, never the producer (AD-11).
 */
import { Schema } from "effect";
import { JobId, MemoryVersionId, PrecedentId, ProposalId, ReviewId, RunId, UserId } from "../ids.js";
import { ReviewSubject } from "../messages/in/humanVerdict.js";
import { Precedent } from "../proposals.js";
import { Kind } from "../vocabulary.js";

export const PrecedentProposed = Schema.TaggedStruct("PrecedentProposed", {
  proposalId: ProposalId,
  jobId: JobId,
  runId: RunId,
  kind: Kind,
  precedent: Precedent,
});
export type PrecedentProposed = typeof PrecedentProposed.Type;

export const ReviewRecorded = Schema.TaggedStruct("ReviewRecorded", {
  reviewId: ReviewId,
  subject: ReviewSubject,
  producer: Schema.TaggedUnion({ Run: { runId: RunId }, User: { userId: UserId } }),
  reviewer: Schema.TaggedUnion({ User: { userId: UserId }, Rule: { rule: Schema.NonEmptyString } }),
  approve: Schema.Boolean,
});
export type ReviewRecorded = typeof ReviewRecorded.Type;

export const PrecedentCommitted = Schema.TaggedStruct("PrecedentCommitted", {
  precedentId: PrecedentId,
  proposalId: ProposalId,
  reviewId: ReviewId,
  kind: Kind,
  memoryVersionId: MemoryVersionId,
});
export type PrecedentCommitted = typeof PrecedentCommitted.Type;

export const memoryEvents = [PrecedentProposed, ReviewRecorded, PrecedentCommitted] as const;
