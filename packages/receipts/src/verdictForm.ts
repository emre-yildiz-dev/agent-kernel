/**
 * The judge's blind form (story 76, AD-16): the kind the judge sees and a reason. The verdict's outcome travels
 * beside the form, never in it. The category list is story 11's; the form takes the category by name.
 */
import { Schema } from "effect";
import { BandId, ClauseId } from "./policy.js";

export const VerdictForm = Schema.Struct({
  band: BandId,
  clause: ClauseId,
  category: Schema.NonEmptyString,
  /** What on the receipt decided it. */
  reason: Schema.NonEmptyString,
});
export type VerdictForm = typeof VerdictForm.Type;
