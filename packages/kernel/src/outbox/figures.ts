/**
 * The figures of a question's answer (story 68, REQ-307, AD-21 rules 3 and 5): a count or a sum the kernel computes
 * itself, in plain integer arithmetic, with its trust label (INV-9). No model computes a figure.
 *
 * - A count is `counted`: the kernel counted the rows.
 * - A sum is the exact integer sum of its parts, with the least trusted label among them, as `addEnergy` combines
 *   labels. An empty sum is 0, `counted`. A sum past `Number.MAX_SAFE_INTEGER` is a `RangeError`: the kernel never
 *   hands out a rounded figure.
 * - A sum of money (story 101, REQ-595): its parts name their price lists and their basis, which `addEnergy` joins and
 *   combines. When the sum names a price list, the figure lists every price-list version it covers and every basis it
 *   covers: `billed` for an all-billed sum, `list-price equivalent` for an all-notional one, both for a mix. A sum that
 *   names no price list (tokens, an empty sum) carries neither key.
 *
 * Pure (INV-14): no service.
 *
 * @module
 */
import type { PriceListVersionId } from "@kernel/domain/ids";
import type { AnswerFigure } from "@kernel/domain/messages/out/exports/answer";
import type { LabelledCount, MoneyBasis, PriceBasis } from "@kernel/domain/numbers";
import { addEnergy, noEnergy } from "../rules/energy.js";

/**
 * One part of a Sum: its labelled value and, for money, the price lists it was priced from and its basis when not all
 * billed (absent: billed). A part without money carries neither.
 */
export interface SumPart extends LabelledCount {
  readonly priceListVersionIds?: ReadonlyArray<PriceListVersionId>;
  readonly basis?: MoneyBasis;
}

/** The count of `n` rows, labelled `counted`. */
export const countFigure = (name: string, n: number): AnswerFigure => ({ name, value: { value: n, label: "counted" } });

/** Each basis a combined money basis covers (`combineBasis`'s result): absent is all billed. */
export const basesOf = (basis: MoneyBasis | undefined): ReadonlyArray<PriceBasis> =>
  basis === undefined
    ? ["billed"]
    : basis === "list-price equivalent"
      ? ["list-price equivalent"]
      : ["billed", "list-price equivalent"];

/**
 * The exact sum of `parts`, labelled with the least trusted label among them; 0, `counted`, when there are none. When
 * the parts name price lists, the figure also names those versions and the bases the sum covers.
 */
export const sumFigure = (name: string, parts: ReadonlyArray<SumPart>): AnswerFigure => {
  let value = 0;
  let labelled = noEnergy;
  for (const part of parts) {
    value += part.value;
    if (!Number.isSafeInteger(value)) throw new RangeError("the sum is past Number.MAX_SAFE_INTEGER");
    labelled = addEnergy(labelled, {
      microUsd: part.value,
      label: part.label,
      priceListVersionIds: part.priceListVersionIds ?? [],
      ...(part.basis === undefined ? {} : { basis: part.basis }),
    });
  }
  const figure: AnswerFigure = { name, value: { value, label: labelled.label } };
  if (labelled.priceListVersionIds.length === 0) return figure;
  return { ...figure, priceListVersionIds: labelled.priceListVersionIds, bases: basesOf(labelled.basis) };
};
