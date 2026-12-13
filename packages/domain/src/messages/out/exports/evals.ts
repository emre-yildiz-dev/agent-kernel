/**
 * The `evals` export (story 18, capability map 6, AD-24): per bundle version and kind, the judged pool, the replay
 * result, the look passed, the signer, the ladder and alarm state, and the 95% upper bound on the counted error rate.
 */
import { Schema } from "effect";
import { BundleVersionId, PromotionId, UserId } from "../../../ids.js";
import { LabelledCount } from "../../../numbers.js";
import { Actor, Kind, WorkingDay } from "../../../vocabulary.js";
import { LabelledScore } from "../closed.js";

export const EvalsRow = Schema.Struct({
  bundleVersionId: BundleVersionId,
  kind: Kind,
  judged: LabelledCount,
  countedErrors: LabelledCount,
  replayed: LabelledCount,
  /** The look the version passed at, by its judged count. */
  look: Schema.optionalKey(LabelledCount),
  signer: Schema.optionalKey(UserId),
  earned: Schema.Boolean,
  alarm: Schema.Boolean,
  /** One-sided 95% upper bound, labelled estimated. */
  upperBound: LabelledScore,
  /**
   * The gate of the version's latest promotion for this kind, from its latest `GateComputed` (story 54): the counted
   * errors, the answer, and the golden jobs of this kind whose derived kind is another (REQ-544).
   */
  gate: Schema.optionalKey(
    Schema.Struct({
      countedErrors: LabelledCount,
      passed: Schema.Boolean,
      notEnoughEvidence: Schema.Boolean,
      misassignedGolden: LabelledCount,
    }),
  ),
});
export type EvalsRow = typeof EvalsRow.Type;

/** A promotion and where it stands, so the operator can sign it (a `Review` of a student version names it). */
export const PromotionListing = Schema.Struct({
  promotionId: PromotionId,
  bundleVersionId: BundleVersionId,
  state: Schema.Literals(["replaying", "awaiting-signature", "signed", "refused"]),
  /** The kinds that passed the gate. */
  kinds: Schema.Array(Kind),
  /** Why the kernel refused it (story 55, REQ-563): present exactly when `state` is `refused`. */
  refusal: Schema.optionalKey(Schema.Literals(["earned-kinds-cap", "no-kind-passed", "signature-refused"])),
});
export type PromotionListing = typeof PromotionListing.Type;

/**
 * One change of the ladder (story 54, REQ-210): a signed promotion (one per kind it names), a demotion, or an
 * override with who made it and why.
 */
export const LadderChange = Schema.Struct({
  workingDay: WorkingDay,
  kind: Kind,
  change: Schema.Literals(["signed", "demoted", "overridden"]),
  bundleVersionId: Schema.optionalKey(BundleVersionId),
  by: Schema.optionalKey(UserId),
  reason: Schema.optionalKey(Schema.NonEmptyString),
  earned: Schema.optionalKey(Schema.Boolean),
});
export type LadderChange = typeof LadderChange.Type;

/**
 * Finance's agreement with the golden set on one working day (story 54, REQ-520): the golden jobs judged that day,
 * those whose verdict equals the known answer, and those whose derived kind is another than the known one.
 */
export const GoldenAgreement = Schema.Struct({
  workingDay: WorkingDay,
  judged: LabelledCount,
  agree: LabelledCount,
  otherKind: LabelledCount,
});
export type GoldenAgreement = typeof GoldenAgreement.Type;

/**
 * One published bundle version (story 55, REQ-562): who published it (a user, or `bootstrap` for the seeded version)
 * and on which working day. Never the bundle's content.
 */
export const BundlePublication = Schema.Struct({
  bundleVersionId: BundleVersionId,
  publishedBy: Actor,
  workingDay: WorkingDay,
});
export type BundlePublication = typeof BundlePublication.Type;

export const EvalsExport = Schema.TaggedStruct("evals", {
  rows: Schema.Array(EvalsRow),
  promotions: Schema.Array(PromotionListing),
  history: Schema.optionalKey(Schema.Array(LadderChange)),
  golden: Schema.optionalKey(Schema.Array(GoldenAgreement)),
  /** Every published version, newest last (story 55, REQ-562). Optional like `history`; the kernel always sends it. */
  versions: Schema.optionalKey(Schema.Array(BundlePublication)),
});
export type EvalsExport = typeof EvalsExport.Type;
