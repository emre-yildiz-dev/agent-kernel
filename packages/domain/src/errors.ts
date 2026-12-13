/**
 * Errors that cross a package boundary (story 4, AD-18). Each is a tagged error with no field: the tag is the
 * reason, and content lives in the record only.
 */
import { Schema } from "effect";

/** An upload whose first bytes are not JPEG, PNG or WebP (AD-22). */
export class ImageTypeRefused extends Schema.TaggedError<ImageTypeRefused>()("ImageTypeRefused", {}) {}

/** An upload over the size limit (AD-22). */
export class ImageTooLarge extends Schema.TaggedError<ImageTooLarge>()("ImageTooLarge", {}) {}

/** An upload whose header gives a side outside the bounds of `ImageSideBounds` (story 22, REQ-511, AD-22 rule 1). */
export class ImageDimensionsRefused extends Schema.TaggedError<ImageDimensionsRefused>()(
  "ImageDimensionsRefused",
  {},
) {}

/** A message or a read the kernel names but has no handler for yet (story 22, REQ-124). */
export class NotBuiltYet extends Schema.TaggedError<NotBuiltYet>()("NotBuiltYet", {}) {}

/** A planned query outside the asker's catalogue (AD-21). */
export class QuestionOutsideCatalogue extends Schema.TaggedError<QuestionOutsideCatalogue>()(
  "QuestionOutsideCatalogue",
  {},
) {}

/** The planning run proposed no valid query (AD-21). */
export class QuestionPlanningFailed extends Schema.TaggedError<QuestionPlanningFailed>()(
  "QuestionPlanningFailed",
  {},
) {}

/** The planning run found no catalogue query that fits the question (story 69, REQ-548, AD-21). */
export class QuestionNoQueryFits extends Schema.TaggedError<QuestionNoQueryFits>()("QuestionNoQueryFits", {}) {}

/** The asker has used the day's questions (AD-21). */
export class QuestionPastDailyLimit extends Schema.TaggedError<QuestionPastDailyLimit>()(
  "QuestionPastDailyLimit",
  {},
) {}

/**
 * The message is none of the five in messages of the pack. Nothing was stored. Raised by the Inbox (story 22); moved
 * here by story 25 so the API can declare it (400 at the endpoint).
 */
export class MessageRefused extends Schema.TaggedError<MessageRefused>()("MessageRefused", {}) {}

/**
 * The job or image is not one the principal may see, or does not exist: the two are one answer, so a read never tells
 * a principal that another person's job exists. Raised by the Outbox (story 22); 404 at the endpoint.
 */
export class NotVisible extends Schema.TaggedError<NotVisible>()("NotVisible", {}) {}

/** The principal's own job has no such out message yet: it is still open, or it ended the other way. 409. */
export class NotYetIssued extends Schema.TaggedError<NotYetIssued>()("NotYetIssued", {}) {}

/** The job is in no recorded queue draw, is unknown, or already carries a verdict. Nothing was appended. 409. */
export class VerdictRefused extends Schema.TaggedError<VerdictRefused>()("VerdictRefused", {}) {}

/**
 * The refusals of a review of a precedent (story 57), declared on the human-verdict endpoint: no proposal has this id
 * (404), or the proposal already has a review, since a proposal is reviewed once (409). Nothing was stored. Memory
 * re-exports each.
 */
export class ProposalNotFound extends Schema.TaggedError<ProposalNotFound>()("ProposalNotFound", {}) {}

export class ProposalReviewed extends Schema.TaggedError<ProposalReviewed>()("ProposalReviewed", {}) {}

/**
 * The refusals of a promotion's signature, a review of a student version (story 50), declared on the human-verdict
 * endpoint: no promotion has this id (404); the promotion is not waiting for a signature, because its gate is not
 * final yet or it is already signed or refused (409); the signer published the version, and PostgreSQL refused the
 * review (409, INV-11). Nothing was stored.
 */
export class PromotionNotFound extends Schema.TaggedError<PromotionNotFound>()("PromotionNotFound", {}) {}

export class PromotionNotAwaitingSignature extends Schema.TaggedError<PromotionNotAwaitingSignature>()(
  "PromotionNotAwaitingSignature",
  {},
) {}

export class SignerIsPublisher extends Schema.TaggedError<SignerIsPublisher>()("SignerIsPublisher", {}) {}

/**
 * An approval of a precedent refused because its kind's layer is full (story 58, REQ-216, AD-12): the entries live in
 * the newest memory version of that kind already reach `precedentCapacity`. Nothing was stored: no review, version,
 * precedent or event; the proposal stays pending. 409 at the human-verdict endpoint. Memory re-exports it.
 */
export class MemoryAtCapacity extends Schema.TaggedError<MemoryAtCapacity>()("MemoryAtCapacity", {}) {}

/**
 * The refusals of a review of a merge (story 59, REQ-222), declared on the human-verdict endpoint: no distillation has
 * this id (404); the distillation is not waiting for a person's review, because no replayed outcome changed, it has
 * ended (committed or abandoned), or its merge already has a review (409). Nothing was stored.
 */
export class MergeNotFound extends Schema.TaggedError<MergeNotFound>()("MergeNotFound", {}) {}

export class MergeNotAwaitingReview extends Schema.TaggedError<MergeNotAwaitingReview>()(
  "MergeNotAwaitingReview",
  {},
) {}

/** The database was bootstrapped in the other mode (story 73, REQ-125). Nothing was written. 409. */
export class ModeMismatch extends Schema.TaggedError<ModeMismatch>()("ModeMismatch", {}) {}

/*
 * The operator-change store's refusals (story 23), moved here by story 25 so the API declares them on the
 * operator-change endpoint (422, 409 and 404 there). Settings re-exports each.
 */

/** No setting has this name, or the store does not write it (`workingDay`). Nothing was stored. */
export class UnknownSetting extends Schema.TaggedError<UnknownSetting>()("UnknownSetting", {}) {}

/** The value fails the setting's Schema. Nothing was stored. */
export class ValueRefused extends Schema.TaggedError<ValueRefused>()("ValueRefused", {}) {}

/** The setting is fixed for the database's life (`mode`, `anchorDate`) and already applied (AD-15). */
export class SettingIsFixed extends Schema.TaggedError<SettingIsFixed>()("SettingIsFixed", {}) {}

/** The change loosens a check and no second person has confirmed it (AD-13). */
export class ConfirmationMissing extends Schema.TaggedError<ConfirmationMissing>()("ConfirmationMissing", {}) {}

/** No operator change has this id. */
export class ChangeNotFound extends Schema.TaggedError<ChangeNotFound>()("ChangeNotFound", {}) {}

/** The change is already applied. */
export class ChangeAlreadyApplied extends Schema.TaggedError<ChangeAlreadyApplied>()("ChangeAlreadyApplied", {}) {}

/**
 * The confirmer is the change's proposer (story 60, AD-13): PostgreSQL refused the confirmation row. Nothing was
 * stored. Moved here by story 25, which merged after story 60; 409 at the operator-change endpoint.
 */
export class ConfirmerIsProposer extends Schema.TaggedError<ConfirmerIsProposer>()("ConfirmerIsProposer", {}) {}

/**
 * A bundle example is no agreeing pair (AD-11, H9): its job has no issued decision by a decision run, its verdict is
 * missing or disagrees, it was reversed, or its answer is not the issued outcome. Nothing was stored. Story 48's
 * refusal, moved here by story 25; 422 at the operator-change endpoint.
 */
export class ExampleRefused extends Schema.TaggedError<ExampleRefused>()("ExampleRefused", {}) {}

/** The pack refused the bundle's values under the current policy (REQ-473). Nothing was stored. Story 48's; 422. */
export class BundleValuesRefused extends Schema.TaggedError<BundleValuesRefused>()("BundleValuesRefused", {}) {}

/**
 * An override may not restore this kind (story 87, REQ-465, AD-14): the live version's signed promotion does not name
 * it, or no promotion is signed. Nothing was stored. 409 at the human-verdict and the operator-change endpoints.
 */
export class OverrideNotEarnable extends Schema.TaggedError<OverrideNotEarnable>()("OverrideNotEarnable", {}) {}

/**
 * A restore is confirmed too late (story 87): a demotion or an un-earning override of its kind was recorded after it
 * was proposed, or the live version changed since. Nothing was stored; the operator proposes again. 409 at the
 * operator-change endpoint.
 */
export class OverrideStale extends Schema.TaggedError<OverrideStale>()("OverrideStale", {}) {}

/** Every error class this package defines. */
export const AllErrors = [
  ImageTypeRefused,
  ImageTooLarge,
  ImageDimensionsRefused,
  NotBuiltYet,
  QuestionOutsideCatalogue,
  QuestionPlanningFailed,
  QuestionNoQueryFits,
  QuestionPastDailyLimit,
  MessageRefused,
  NotVisible,
  NotYetIssued,
  VerdictRefused,
  ModeMismatch,
  ProposalNotFound,
  ProposalReviewed,
  PromotionNotFound,
  PromotionNotAwaitingSignature,
  SignerIsPublisher,
  MemoryAtCapacity,
  MergeNotFound,
  MergeNotAwaitingReview,
  UnknownSetting,
  ValueRefused,
  SettingIsFixed,
  ConfirmationMissing,
  ChangeNotFound,
  ChangeAlreadyApplied,
  ConfirmerIsProposer,
  ExampleRefused,
  BundleValuesRefused,
  OverrideNotEarnable,
  OverrideStale,
] as const;
