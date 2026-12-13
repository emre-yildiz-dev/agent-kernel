/**
 * The receipt pack's values in a bundle version (story 76, AD-23): the amount limit that forces the teacher and the
 * field check's threshold. Changing either is a new bundle version.
 */
import { Probability } from "@kernel/domain/numbers";
import { Schema } from "effect";
import { Amount } from "./amount.js";
import type { Policy } from "./policy.js";

export const BundleValues = Schema.Struct({
  amountLimit: Amount,
  /** A field passes the field check at this probability or more. */
  fieldCheckThreshold: Probability,
});
export type BundleValues = typeof BundleValues.Type;

/**
 * The pack's check of a bundle's values against the current policy (architecture 1.5.10, REQ-473): an amount limit in
 * a currency other than the policy's is refused, so the case cannot arise from a typo.
 */
export const bundleRefusal = (a: { readonly values: BundleValues; readonly policy: Policy }): string | undefined =>
  a.values.amountLimit.currency === a.policy.currency ? undefined : "limit-other-currency";
