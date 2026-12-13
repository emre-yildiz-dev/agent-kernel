/**
 * Promotion and replay events (story 4; written by stories 49 and 50). "Gate" is the promotion gate only.
 */
import { Schema } from "effect";
import { BundleVersionId, DistillationId, JobId, PromotionId, UserId } from "../ids.js";
import { NonNegativeInt } from "../numbers.js";
import { type DomainPack, outcomeOf } from "../pack.js";
import { Kind } from "../vocabulary.js";

export const PromotionRequested = Schema.TaggedStruct("PromotionRequested", {
  promotionId: PromotionId,
  bundleVersionId: BundleVersionId,
  by: UserId,
});
export type PromotionRequested = typeof PromotionRequested.Type;

/** One replayed job under a named bundle version, for a promotion or a distillation. It issues nothing. */
export const replayEndedOf = <P extends DomainPack>(pack: P) =>
  Schema.TaggedStruct("ReplayEnded", {
    promotionId: Schema.optionalKey(PromotionId),
    distillationId: Schema.optionalKey(DistillationId),
    jobId: JobId,
    bundleVersionId: BundleVersionId,
    result: Schema.Union([outcomeOf(pack), Schema.Literal("would-pass-up")]),
  });

/**
 * The gate after one batch of a promotion, or its final answer (story 50). Per kind: the look passed, the counted
 * errors, the answer (passed; failed is `passed: false, notEnoughEvidence: false`), and `misassignedGolden`, the golden
 * jobs of that known kind in its order whose kernel-derived kind is another kind (REQ-543). `missingResults`: the
 * replays the batch started that have no result after the poll limit (REQ-539).
 */
export const GateComputed = Schema.TaggedStruct("GateComputed", {
  promotionId: PromotionId,
  missingResults: NonNegativeInt,
  kinds: Schema.Array(
    Schema.Struct({
      kind: Kind,
      look: Schema.optionalKey(Schema.Literals([437, 636, 810, 971])),
      countedErrors: NonNegativeInt,
      passed: Schema.Boolean,
      notEnoughEvidence: Schema.Boolean,
      misassignedGolden: NonNegativeInt,
    }),
  ),
});
export type GateComputed = typeof GateComputed.Type;

export const PromotionRefused = Schema.TaggedStruct("PromotionRefused", {
  promotionId: PromotionId,
  reason: Schema.Literals(["earned-kinds-cap", "no-kind-passed", "signature-refused"]),
});
export type PromotionRefused = typeof PromotionRefused.Type;

export const promotionEventsOf = <P extends DomainPack>(pack: P) =>
  [PromotionRequested, replayEndedOf(pack), GateComputed, PromotionRefused] as const;
