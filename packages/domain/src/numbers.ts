/**
 * Labelled numbers (story 4, AD-9). Every metered quantity carries one trust label. Money is an integer count of
 * micro-USD that names its price-list version. A token count names its source.
 */
import { Schema } from "effect";
import { PriceListVersionId } from "./ids.js";

/** How far a metered number can be trusted. */
export const TrustLabel = Schema.Literals(["counted", "reported", "converted", "estimated"]);
export type TrustLabel = typeof TrustLabel.Type;

export const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
export type NonNegativeInt = typeof NonNegativeInt.Type;

/** A count with its trust label. */
export const LabelledCount = Schema.Struct({ value: NonNegativeInt, label: TrustLabel });
export type LabelledCount = typeof LabelledCount.Type;

/** Where a token count came from: the provider's usage, or the scripted provider's estimate. */
export const TokenSource = Schema.Literals(["provider", "scripted"]);
export type TokenSource = typeof TokenSource.Type;

export const TokenCount = Schema.Struct({ value: NonNegativeInt, label: TrustLabel, source: TokenSource });
export type TokenCount = typeof TokenCount.Type;

/**
 * The basis of a price-list entry (story 63, AD-9): `billed` when the provider charges that price for each token,
 * `list-price equivalent` when the provider is paid by subscription and the price only stands in for the budget's
 * arithmetic. The operator states it; an entry that states none is `billed`.
 */
export const PriceBasis = Schema.Literals(["billed", "list-price equivalent"]);
export type PriceBasis = typeof PriceBasis.Type;

/**
 * The basis money carries (story 63, REQ-591): `list-price equivalent` when all of it was converted through such
 * entries, `includes list-price equivalent` when a sum mixes it with billed money. Absent: all of it billed. Still
 * labelled `converted` (no fifth label, INV-9).
 */
export const MoneyBasis = Schema.Literals(["list-price equivalent", "includes list-price equivalent"]);
export type MoneyBasis = typeof MoneyBasis.Type;

/**
 * Metered cost: integer micro-USD, its label, the price list it was priced from, and its basis when not all billed.
 * The key is optional: the record is append-only, and every event written before it decodes as billed.
 */
export const Money = Schema.Struct({
  microUsd: NonNegativeInt,
  label: TrustLabel,
  priceListVersionId: PriceListVersionId,
  basis: Schema.optionalKey(MoneyBasis),
});
export type Money = typeof Money.Type;

/** A finite number from 0 to 1. */
export const Probability = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));
export type Probability = typeof Probability.Type;
