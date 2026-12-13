/**
 * The distillation rows of the `energy` export (story 59, REQ-285, INV-9), over hand-built rows: one row per kind, the
 * sum of its distiller calls priced from the provider's report, unpriced calls counted apart, a kind with no priced
 * call left out.
 */
import { describe, expect, it } from "@effect/vitest";
import { PriceListVersionId } from "@kernel/domain/ids";
import type { Money } from "@kernel/domain/numbers";
import { type DistillationCallRow, distillationCostsOf } from "@kernel/kernel/outbox/distillationCost";

const PRICES = PriceListVersionId.make("01937a00-0000-7000-8059-000000000001");

const money = (microUsd: number): Money => ({ microUsd, label: "converted", priceListVersionId: PRICES });

const priced = (kind: string, microUsd: number): DistillationCallRow => ({
  kind,
  metered: { cost: money(microUsd), providerReported: true },
});

describe("distillationCostsOf (REQ-285)", () => {
  it("one row per kind, the sum of its priced calls, labelled as metered", () => {
    expect(distillationCostsOf([priced("meals", 100), priced("taxi", 40), priced("meals", 250)])).toEqual({
      distillation: [
        { kind: "meals", energy: money(350) },
        { kind: "taxi", energy: money(40) },
      ],
      unpricedCalls: 0,
    });
  });

  it("counts a call without a provider report or a cost apart; a kind with no priced call has no row", () => {
    const rows: ReadonlyArray<DistillationCallRow> = [
      priced("meals", 100),
      { kind: "meals", metered: null },
      { kind: "taxi", metered: { providerReported: false } },
    ];
    expect(distillationCostsOf(rows)).toEqual({
      distillation: [{ kind: "meals", energy: money(100) }],
      unpricedCalls: 2,
    });
  });
});
