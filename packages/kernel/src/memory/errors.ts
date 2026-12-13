/**
 * Memory's errors (story 75, AD-18): field-free tags, so no SQL, driver text or cause leaves Memory.
 */
import { Schema } from "effect";

/** PostgreSQL refused the review: its reviewer is its producer (AD-11, `reviews_reviewer_is_not_producer`). */
export class ReviewerIsProducer extends Schema.TaggedError<ReviewerIsProducer>()("ReviewerIsProducer", {}) {}

/** The database failed, or a stored row did not map back. Nothing of the failed call was stored. */
export class MemoryUnavailable extends Schema.TaggedError<MemoryUnavailable>()("MemoryUnavailable", {}) {}

/** A review's refusals (story 57), declared by the API in `packages/domain`: no such proposal, or already reviewed. */
/** An approval refused because the kind's layer is full (story 58, REQ-216), declared by the API in `domain`. */
export { MemoryAtCapacity, ProposalNotFound, ProposalReviewed } from "@kernel/domain/errors";
