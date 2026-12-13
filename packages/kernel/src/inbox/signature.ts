/**
 * The signature of a promotion (story 50, REQ-194, REQ-195, INV-11, INV-17, AD-11, AD-17): a `Review` whose subject is
 * a student version, by an operator (the role table). Refused, with nothing stored, when no promotion has the id
 * (`PromotionNotFound`), or the promotion is not waiting for its signature: its gate is not final yet, or it is already
 * signed or refused (`PromotionNotAwaitingSignature`). Otherwise the review is stored through `Reviews` with the
 * version's publisher as producer and the session's principal as reviewer; PostgreSQL refuses the publisher's own
 * signature (`reviews_reviewer_is_not_producer`), answered as `SignerIsPublisher`. Then the promotion's approval is
 * completed with the review's id only: the workflow loads that row and verifies it. A disapproving review is stored
 * and completes the approval too; the workflow's `commit` refuses it.
 */
import type { Principal } from "@kernel/domain/api/session";
import { PromotionNotAwaitingSignature, PromotionNotFound, SignerIsPublisher } from "@kernel/domain/errors";
import { type PromotionId, UserId } from "@kernel/domain/ids";
import type { Review } from "@kernel/domain/messages/in/humanVerdict";
import { Effect, Option } from "effect";
import { Reviews } from "../memory/Reviews.js";
import { promotion, promotionSignature } from "../workflows/promotion/promotion.js";
import { awaitingSignature, publisherOf, requestOf } from "../workflows/promotion/steps.js";
import type { Accepted } from "./job.js";

/** A review of a student version: the signature of one promotion. */
export type SignatureReview = Review & {
  readonly subject: { readonly _tag: "StudentVersion"; readonly promotionId: PromotionId };
};

/** Takes one signature from `principal`, and answers no id. */
export const acceptSignature = (review: SignatureReview, principal: Principal) =>
  Effect.gen(function* () {
    const { promotionId } = review.subject;
    const request = yield* requestOf(promotionId);
    if (Option.isNone(request)) return yield* new PromotionNotFound();
    if (!(yield* awaitingSignature(promotionId))) return yield* new PromotionNotAwaitingSignature();
    const { bundleVersionId } = request.value;
    const publisher = yield* publisherOf(bundleVersionId);
    // The Inbox never requests a version the bootstrap published, so a waiting promotion's publisher is a person.
    if (Option.isNone(publisher) || publisher.value === "bootstrap") return yield* new PromotionNotAwaitingSignature();

    const reviewId = yield* (yield* Reviews)
      .record({ review, producer: { _tag: "User", userId: UserId.make(publisher.value) }, by: principal })
      .pipe(Effect.catchTag("ReviewerIsProducer", () => Effect.fail(new SignerIsPublisher())));
    const executionId = yield* promotion.executionId({ promotionId, bundleVersionId });
    yield* promotionSignature.complete({ workflow: promotion, executionId, reviewId });
    const accepted: Accepted = {};
    return accepted;
  });
