/**
 * The `HumanVerdict` in message (story 4): a person rules. Variants: a finance verdict on a job, a review of a
 * proposal (precedent, merge, student version), an override of a kind's ladder state. The judge or reviewer is the
 * principal, never a payload field (AD-11, AD-17).
 */
import { Schema } from "effect";
import { DistillationId, JobId, PromotionId, ProposalId } from "../../ids.js";
import { type DomainPack, outcomeOf } from "../../pack.js";
import { Kind } from "../../vocabulary.js";

/** What a review rules on. */
export const ReviewSubject = Schema.TaggedUnion({
  Precedent: { proposalId: ProposalId },
  Merge: { distillationId: DistillationId },
  StudentVersion: { promotionId: PromotionId },
});
export type ReviewSubject = typeof ReviewSubject.Type;

export const financeVerdictOf = <P extends DomainPack>(pack: P) => {
  const form: P["schemas"]["verdictForm"] = pack.schemas.verdictForm;
  return Schema.TaggedStruct("FinanceVerdict", { jobId: JobId, verdict: outcomeOf(pack), form });
};

export const Review = Schema.TaggedStruct("Review", {
  subject: ReviewSubject,
  approve: Schema.Boolean,
  note: Schema.optionalKey(Schema.NonEmptyString),
});
export type Review = typeof Review.Type;

export const Override = Schema.TaggedStruct("Override", {
  kind: Kind,
  earned: Schema.Boolean,
  reason: Schema.NonEmptyString,
});
export type Override = typeof Override.Type;

export const humanVerdictOf = <P extends DomainPack>(pack: P) =>
  Schema.Union([financeVerdictOf(pack), Review, Override]);
