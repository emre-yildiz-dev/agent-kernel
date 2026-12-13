/**
 * A person's review of a merge (story 59, REQ-222, INV-11, INV-17, AD-11, AD-17): a `Review` whose subject is a merge,
 * by finance (the role table). Refused, with nothing stored, when no distillation has the id (`MergeNotFound`), or the
 * distillation is not waiting for a person's review (`MergeNotAwaitingReview`): no replayed outcome changed, it has
 * committed or been abandoned, or its merge already has a review (then the approval is completed again with that
 * review, in case its first completion failed). Otherwise the review is stored through `Reviews` with
 * the distiller run as producer and the session's principal as reviewer, then the distillation's approval is completed
 * with the review's id only: the workflow loads that row and verifies it. A disapproving review is stored and
 * completes the approval too; the workflow's `commit` abandons the distillation as `review-refused`.
 *
 * A precedent approval refused at capacity starts the kind's distillation (REQ-294): `distillOnCapacity`.
 */
import { Db } from "@kernel/db/Db";
import { memoryProposals, memoryReviews } from "@kernel/db/schema/memory";
import type { Principal } from "@kernel/domain/api/session";
import { MergeNotAwaitingReview, MergeNotFound } from "@kernel/domain/errors";
import { type DistillationId, type ProposalId, ReviewId } from "@kernel/domain/ids";
import type { Review } from "@kernel/domain/messages/in/humanVerdict";
import { Kind } from "@kernel/domain/vocabulary";
import { and, eq, sql } from "drizzle-orm";
import { Cause, Effect } from "effect";
import { MemoryAtCapacity } from "../memory/errors.js";
import { distillationFacts, startDistillation } from "../memory/merges.js";
import { MEMORY_LOCK } from "../memory/proposals.js";
import { Reviews } from "../memory/Reviews.js";
import { unavailable } from "../record/errors.js";
import { distillation, mergeReview } from "../workflows/distillation/distillation.js";
import { awaitsMergeReview } from "../workflows/distillation/steps.js";
import type { Accepted } from "./job.js";

/** A review of a merge. */
export type MergeReview = Review & {
  readonly subject: { readonly _tag: "Merge"; readonly distillationId: DistillationId };
};

/** The merge's review row's id, if it has one. */
const reviewOf = (distillationId: DistillationId) =>
  unavailable(
    Effect.gen(function* () {
      const db = yield* Db;
      const rows = yield* db
        .select({ id: memoryReviews.id })
        .from(memoryReviews)
        .where(and(eq(memoryReviews.subject, "merge"), eq(memoryReviews.subjectId, distillationId)))
        .limit(1);
      const id = rows[0]?.id;
      return id === undefined ? undefined : ReviewId.make(id);
    }),
  );

/** Takes one review of a merge from `principal`, and answers no id. */
export const acceptMergeReview = (review: MergeReview, principal: Principal) =>
  Effect.gen(function* () {
    const { distillationId } = review.subject;
    const facts = yield* distillationFacts(distillationId);
    if (facts.started === undefined) return yield* new MergeNotFound();
    if (!awaitsMergeReview(facts) || facts.cited === undefined) return yield* new MergeNotAwaitingReview();
    const runId = facts.cited.runId;
    const executionId = yield* distillation.executionId({ distillationId });
    const reviews = yield* Reviews;
    const db = yield* Db;
    // Under the memory lock, so two reviews at once cannot both be stored: the second finds the first.
    const stored = yield* db.transaction(() =>
      Effect.gen(function* () {
        yield* db.execute(sql`select pg_advisory_xact_lock(${sql.raw(String(MEMORY_LOCK))})`);
        const earlier = yield* reviewOf(distillationId);
        if (earlier !== undefined) return { earlier };
        const reviewId = yield* reviews.record({ review, producer: { _tag: "Run", runId }, by: principal });
        return { reviewId };
      }),
    );
    if (stored.earlier !== undefined) {
      // The merge was reviewed and its completion may have failed: complete it with that review (the first
      // completion wins), and refuse this one.
      yield* mergeReview.complete({ workflow: distillation, executionId, reviewId: stored.earlier });
      return yield* new MergeNotAwaitingReview();
    }
    yield* mergeReview.complete({ workflow: distillation, executionId, reviewId: stored.reviewId });
    const accepted: Accepted = {};
    return accepted;
  });

/**
 * After an approval of `proposalId` was refused as `MemoryAtCapacity`: starts the distillation of the proposal's kind,
 * or finds its open one, and starts `distillation@1` without waiting (the same execution for an open one: it is keyed
 * by the distillation id). Then fails `MemoryAtCapacity` as before.
 */
export const distillOnCapacity = (proposalId: ProposalId) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const [proposal] = yield* unavailable(
      db.select({ kind: memoryProposals.kind }).from(memoryProposals).where(eq(memoryProposals.id, proposalId)),
    );
    if (proposal !== undefined) {
      const { distillationId } = yield* startDistillation(Kind.make(proposal.kind));
      yield* distillation.execute({ distillationId }, { discard: true });
    }
  }).pipe(
    // The refusal is the answer whatever the start did: a failed start never replaces the declared 409 (the next
    // refusal starts it again). An interruption stays one.
    Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.void)),
    Effect.andThen(Effect.fail(new MemoryAtCapacity())),
  );
