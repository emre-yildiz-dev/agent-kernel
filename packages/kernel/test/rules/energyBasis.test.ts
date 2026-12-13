/**
 * How sums carry the basis of their money (story 63, REQ-592): `combineBasis` over every pair, `addEnergy` with the
 * empty sum neutral to the basis, `fromMoney` and `moneyOfEnergy` keeping it, and a job's energy through the rule.
 */
import { describe, expect, it } from "@effect/vitest";
import { CallId, JobId, PriceListVersionId } from "@kernel/domain/ids";
import type { Money, MoneyBasis } from "@kernel/domain/numbers";
import {
  addEnergy,
  combineBasis,
  energy,
  fromMoney,
  type LabelledEnergy,
  moneyOfEnergy,
  noEnergy,
  type RecordRow,
} from "@kernel/kernel/rules/energy";

const uuid = (prefix: string, n: number) => `01937a00-0000-7000-8${prefix}-${n.toString(16).padStart(12, "0")}`;
const PRICES_1 = PriceListVersionId.make(uuid("063", 1));
const PRICES_2 = PriceListVersionId.make(uuid("063", 2));
const LPE = "list-price equivalent" as const;
const INCLUDES = "includes list-price equivalent" as const;

const part = (microUsd: number, basis?: MoneyBasis, prices = PRICES_1): LabelledEnergy => ({
  microUsd,
  label: "converted",
  priceListVersionIds: [prices],
  ...(basis === undefined ? {} : { basis }),
});

describe("combineBasis (story 63)", () => {
  const cases: ReadonlyArray<readonly [MoneyBasis | undefined, MoneyBasis | undefined, MoneyBasis | undefined]> = [
    [undefined, undefined, undefined],
    [LPE, LPE, LPE],
    [undefined, LPE, INCLUDES],
    [LPE, undefined, INCLUDES],
    [INCLUDES, undefined, INCLUDES],
    [undefined, INCLUDES, INCLUDES],
    [INCLUDES, LPE, INCLUDES],
    [LPE, INCLUDES, INCLUDES],
    [INCLUDES, INCLUDES, INCLUDES],
  ];
  it.each(cases)("%s + %s = %s", (a, b, expected) => {
    expect(combineBasis(a, b)).toBe(expected);
  });
});

describe("addEnergy: basis (story 63, REQ-592)", () => {
  it("the empty sum is neutral: noEnergy + list-price equivalent is list-price equivalent, not includes", () => {
    expect(addEnergy(noEnergy, part(10, LPE))).toEqual(part(10, LPE));
    expect(addEnergy(part(10, LPE), noEnergy)).toEqual(part(10, LPE));
    expect(addEnergy(noEnergy, part(10, LPE), noEnergy, part(5, LPE)).basis).toBe(LPE);
  });

  it("list-price equivalent + list-price equivalent is list-price equivalent", () => {
    expect(addEnergy(part(10, LPE), part(5, LPE, PRICES_2))).toEqual({
      microUsd: 15,
      label: "converted",
      priceListVersionIds: [PRICES_1, PRICES_2],
      basis: LPE,
    });
  });

  it("billed + list-price equivalent includes list-price equivalent, in either order", () => {
    expect(addEnergy(part(10), part(5, LPE)).basis).toBe(INCLUDES);
    expect(addEnergy(part(5, LPE), part(10)).basis).toBe(INCLUDES);
  });

  it("a zero-cost billed part still makes the sum include list-price equivalent", () => {
    expect(addEnergy(part(0), part(5, LPE)).basis).toBe(INCLUDES);
    expect(addEnergy(part(5, LPE), part(0)).basis).toBe(INCLUDES);
  });

  it("billed + billed has no basis key", () => {
    const sum = addEnergy(part(10), part(5));
    expect(sum).toEqual({ microUsd: 15, label: "converted", priceListVersionIds: [PRICES_1] });
    expect("basis" in sum).toBe(false);
    expect("basis" in addEnergy()).toBe(false);
    expect("basis" in addEnergy(noEnergy, part(3), noEnergy)).toBe(false);
  });

  it("includes + anything is includes", () => {
    for (const other of [part(1), part(1, LPE), part(1, INCLUDES)]) {
      expect(addEnergy(part(10, INCLUDES), other).basis).toBe(INCLUDES);
      expect(addEnergy(other, part(10, INCLUDES)).basis).toBe(INCLUDES);
    }
    expect(addEnergy(noEnergy, part(10, INCLUDES)).basis).toBe(INCLUDES);
  });
});

describe("fromMoney and moneyOfEnergy: basis (story 63)", () => {
  const billed: Money = { microUsd: 7, label: "converted", priceListVersionId: PRICES_1 };
  const lpe: Money = { ...billed, basis: LPE };

  it("money keeps its basis as energy, and billed money has none", () => {
    expect(fromMoney(lpe)).toEqual(part(7, LPE));
    expect("basis" in fromMoney(billed)).toBe(false);
  });

  it("a priced sum as money keeps its basis; a billed one has no basis key; an unpriced one is undefined", () => {
    expect(moneyOfEnergy(part(7, INCLUDES))).toEqual({ ...billed, basis: INCLUDES });
    const plain = moneyOfEnergy(part(7));
    expect(plain).toEqual(billed);
    expect(plain !== undefined && "basis" in plain).toBe(false);
    expect(moneyOfEnergy(noEnergy)).toBeUndefined();
  });
});

describe("energy: a job's sums carry the basis (story 63, REQ-592)", () => {
  const JOB = JobId.make(uuid("001", 63));
  let calls = 0;
  const call = (cost: Money, purpose: "live" | "shadow" = "live"): Array<RecordRow> => {
    const callId = CallId.make(uuid("003", ++calls));
    return [
      {
        workingDay: 3,
        event: {
          _tag: "ModelCallStarted",
          callId,
          subject: { _tag: "Job", jobId: JOB },
          purpose,
        } as { readonly _tag: string },
      },
      {
        workingDay: 3,
        event: { _tag: "ModelCallMetered", callId, cost, providerReported: true } as { readonly _tag: string },
      },
    ];
  };
  const money = (microUsd: number, basis?: MoneyBasis): Money => ({
    microUsd,
    label: "converted",
    priceListVersionId: PRICES_1,
    ...(basis === undefined ? {} : { basis }),
  });

  it("live list-price equivalent and billed shadow: live says so, shadow has none, the total includes it", () => {
    const rows = [...call(money(10, LPE)), ...call(money(4), "shadow")];
    const job = energy(rows, JOB, 3);
    expect(job.live.basis).toBe(LPE);
    expect("basis" in job.shadow).toBe(false);
    expect(job.total.basis).toBe(INCLUDES);
    // The empty replay share is neutral.
    expect("basis" in job.replayShare).toBe(false);
  });
});
