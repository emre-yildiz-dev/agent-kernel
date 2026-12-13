/**
 * The `Review` handler of the Inbox (story 57, REQ-214, INV-11, INV-17, AD-11, AD-17), by subject. A review of a
 * precedent proposal is `reviewPrecedent`: the review with the session's principal as reviewer, and on approval the
 * commit of a new memory version with the precedent, in one transaction. A review of a student version is the
 * signature of a promotion, `acceptSignature` (story 50). A review of a merge is `acceptMergeReview` (story 59). An
 * approval refused because the kind's layer is full starts the kind's distillation, then is refused as before
 * (`distillOnCapacity`, REQ-294).
 *
 * The roles that may review each subject are the Inbox's role table's, checked before any handler runs; no payload
 * field names the reviewer.
 */
import { NotBuiltYet } from "@kernel/domain/errors";
import type { Review } from "@kernel/domain/messages/in/humanVerdict";
import { Effect } from "effect";
import { type PrecedentReview, reviewPrecedent } from "../memory/proposals.js";
import type { HandlerContext } from "./dispatch.js";
import type { Accepted } from "./job.js";
import { acceptMergeReview, distillOnCapacity, type MergeReview } from "./mergeReview.js";
import { acceptSignature, type SignatureReview } from "./signature.js";

const isPrecedentReview = (review: Review): review is PrecedentReview => review.subject._tag === "Precedent";

const isMergeReview = (review: Review): review is MergeReview => review.subject._tag === "Merge";

const isSignature = (review: Review): review is SignatureReview => review.subject._tag === "StudentVersion";

/** Takes one `Review` from `principal`. A review answers with no id: its subject is the caller's own. */
export const acceptReview = (message: Review, { principal }: HandlerContext) =>
  Effect.gen(function* () {
    if (isSignature(message)) return yield* acceptSignature(message, principal);
    if (isMergeReview(message)) return yield* acceptMergeReview(message, principal);
    if (!isPrecedentReview(message)) return yield* new NotBuiltYet();
    const proposalId = message.subject.proposalId;
    yield* reviewPrecedent({ review: message, by: principal }).pipe(
      Effect.catchTag("MemoryAtCapacity", () => distillOnCapacity(proposalId)),
    );
    const accepted: Accepted = {};
    return accepted;
  });
