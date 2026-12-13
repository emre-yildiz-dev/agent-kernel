/**
 * Bundle and ladder events (story 4; written by story 48): a published bundle version, a signed promotion, a demotion
 * and an override. The ladder is a projection of these.
 */
import { Schema } from "effect";
import { BundleVersionId, PromotionId, ReviewId, UserId } from "../ids.js";
import { bundleDraftOf } from "../messages/in/operatorChange.js";
import { NonNegativeInt } from "../numbers.js";
import type { DomainPack } from "../pack.js";
import { Actor, Kind } from "../vocabulary.js";

export const bundleVersionPublishedOf = <P extends DomainPack>(pack: P) =>
  Schema.TaggedStruct("BundleVersionPublished", {
    bundleVersionId: BundleVersionId,
    by: Actor,
    bundle: bundleDraftOf(pack),
  });

export const PromotionSigned = Schema.TaggedStruct("PromotionSigned", {
  promotionId: PromotionId,
  bundleVersionId: BundleVersionId,
  kinds: Schema.Array(Kind),
  reviewId: ReviewId,
  signer: UserId,
});
export type PromotionSigned = typeof PromotionSigned.Type;

/** The alarm fired over one of its windows. */
export const KindDemoted = Schema.TaggedStruct("KindDemoted", {
  kind: Kind,
  bundleVersionId: BundleVersionId,
  windowDays: Schema.Literals([5, 10, 20]),
  countedErrors: NonNegativeInt,
  judged: NonNegativeInt,
});
export type KindDemoted = typeof KindDemoted.Type;

export const KindOverridden = Schema.TaggedStruct("KindOverridden", {
  kind: Kind,
  earned: Schema.Boolean,
  by: UserId,
  reason: Schema.NonEmptyString,
});
export type KindOverridden = typeof KindOverridden.Type;

export const ladderEventsOf = <P extends DomainPack>(pack: P) =>
  [bundleVersionPublishedOf(pack), PromotionSigned, KindDemoted, KindOverridden] as const;
