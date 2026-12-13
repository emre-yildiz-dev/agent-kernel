/**
 * Ids (story 4). Every id is a UUID version 7, branded per kind of thing in the type. The image id is the
 * SHA-256 of the received bytes, as 64 lower-case hex digits (AD-22).
 */
import { Schema } from "effect";

/** A UUID version 7 string, the shape of every id but the image id. */
export const Uuid7 = Schema.String.check(Schema.isUUID(7));
export type Uuid7 = typeof Uuid7.Type;

export const JobId = Uuid7.pipe(Schema.brand("JobId"));
export type JobId = typeof JobId.Type;

export const RunId = Uuid7.pipe(Schema.brand("RunId"));
export type RunId = typeof RunId.Type;

export const CallId = Uuid7.pipe(Schema.brand("CallId"));
export type CallId = typeof CallId.Type;

export const EventId = Uuid7.pipe(Schema.brand("EventId"));
export type EventId = typeof EventId.Type;

export const UserId = Uuid7.pipe(Schema.brand("UserId"));
export type UserId = typeof UserId.Type;

export const QuestionId = Uuid7.pipe(Schema.brand("QuestionId"));
export type QuestionId = typeof QuestionId.Type;

export const BundleVersionId = Uuid7.pipe(Schema.brand("BundleVersionId"));
export type BundleVersionId = typeof BundleVersionId.Type;

export const MemoryVersionId = Uuid7.pipe(Schema.brand("MemoryVersionId"));
export type MemoryVersionId = typeof MemoryVersionId.Type;

export const PolicyVersionId = Uuid7.pipe(Schema.brand("PolicyVersionId"));
export type PolicyVersionId = typeof PolicyVersionId.Type;

export const PriceListVersionId = Uuid7.pipe(Schema.brand("PriceListVersionId"));
export type PriceListVersionId = typeof PriceListVersionId.Type;

export const PrecedentId = Uuid7.pipe(Schema.brand("PrecedentId"));
export type PrecedentId = typeof PrecedentId.Type;

export const ProposalId = Uuid7.pipe(Schema.brand("ProposalId"));
export type ProposalId = typeof ProposalId.Type;

export const ReviewId = Uuid7.pipe(Schema.brand("ReviewId"));
export type ReviewId = typeof ReviewId.Type;

export const PromotionId = Uuid7.pipe(Schema.brand("PromotionId"));
export type PromotionId = typeof PromotionId.Type;

export const DistillationId = Uuid7.pipe(Schema.brand("DistillationId"));
export type DistillationId = typeof DistillationId.Type;

export const OperatorChangeId = Uuid7.pipe(Schema.brand("OperatorChangeId"));
export type OperatorChangeId = typeof OperatorChangeId.Type;

/** The SHA-256 of an image's received bytes, as 64 lower-case hex digits. */
export const ImageId = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)).pipe(Schema.brand("ImageId"));
export type ImageId = typeof ImageId.Type;

/** Every id Schema, by name. */
export const AllIds = {
  JobId,
  RunId,
  CallId,
  EventId,
  UserId,
  QuestionId,
  BundleVersionId,
  MemoryVersionId,
  PolicyVersionId,
  PriceListVersionId,
  PrecedentId,
  ProposalId,
  ReviewId,
  PromotionId,
  DistillationId,
  OperatorChangeId,
  ImageId,
} as const;
