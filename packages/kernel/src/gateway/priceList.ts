/**
 * The price list (story 14, REQ-097, AD-9): integer micro-USD per 1,000,000 tokens, keyed by provider and model id,
 * under a price-list version. Bootstrap's decimal USD per million becomes USD x 1,000,000 here. The gateway converts
 * token counts to money with `convert`; a reference with no price gets no cost. The store behind `PriceLists` is a
 * later story's: this one provides a fixed list.
 */
import { PriceListVersionId } from "@kernel/domain/ids";
import { type Money, NonNegativeInt, PriceBasis } from "@kernel/domain/numbers";
import { type ModelReference, Provider } from "@kernel/domain/vocabulary";
import { Context, Effect, Layer, Schema } from "effect";

/** A whole number of at least 1. */
const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

/**
 * The price of one model reference: micro-USD per 1,000,000 input tokens and per 1,000,000 output tokens, and the
 * model's own maximum output in tokens (architecture 1.6.10, REQ-514, REQ-515). The maximum is a fact of the model,
 * published with its prices by one operator; the gateway hands a provider the smaller of it and the cap the run's
 * budget buys (`budget.ts`). `basis` (story 63, REQ-591): what the operator states the price is; absent is `billed`
 * (`basisOf`), so a row stored before the field reads `billed`.
 */
export const Price = Schema.Struct({
  provider: Provider,
  modelId: Schema.NonEmptyString,
  inputMicroUsdPerMillion: NonNegativeInt,
  outputMicroUsdPerMillion: NonNegativeInt,
  maxOutputTokens: PositiveInt,
  basis: Schema.optionalKey(PriceBasis),
});
export type Price = typeof Price.Type;

export const PriceList = Schema.Struct({
  priceListVersionId: PriceListVersionId,
  prices: Schema.Array(Price),
});
export type PriceList = typeof PriceList.Type;

/** The price list the gateway converts with: the current version. */
export class PriceLists extends Context.Service<PriceLists, { readonly current: Effect.Effect<PriceList> }>()(
  "@kernel/kernel/gateway/PriceLists",
) {
  /** Price lists fixed on one list. */
  static readonly fixed = (list: PriceList): Layer.Layer<PriceLists> =>
    Layer.succeed(PriceLists, PriceLists.of({ current: Effect.succeed(list) }));
}

const MILLION = 1_000_000n;

/** The price of a reference in the list, or undefined. */
export const priceOf = (reference: ModelReference, list: PriceList): Price | undefined =>
  list.prices.find((p) => p.provider === reference.provider && p.modelId === reference.modelId);

/** The basis of a price: what it states, else `billed`. */
export const basisOf = (price: Price): PriceBasis => price.basis ?? "billed";

/**
 * The cost of a call: `ceil((input x inputPrice + output x outputPrice) / 1,000,000)` micro-USD, in integer arithmetic,
 * labelled `converted` and naming the list's version. A list-price-equivalent price stamps that basis on the money;
 * a billed one stamps none (REQ-591). Undefined when the list holds no price for the reference.
 */
export const convert = (
  reference: ModelReference,
  inputTokens: number,
  outputTokens: number,
  list: PriceList,
): Money | undefined => {
  const price = priceOf(reference, list);
  if (price === undefined) return undefined;
  const total =
    BigInt(inputTokens) * BigInt(price.inputMicroUsdPerMillion) +
    BigInt(outputTokens) * BigInt(price.outputMicroUsdPerMillion);
  const microUsd = (total + MILLION - 1n) / MILLION;
  return {
    microUsd: Number(microUsd),
    label: "converted",
    priceListVersionId: list.priceListVersionId,
    ...(basisOf(price) === "list-price equivalent" ? { basis: "list-price equivalent" as const } : {}),
  };
};
