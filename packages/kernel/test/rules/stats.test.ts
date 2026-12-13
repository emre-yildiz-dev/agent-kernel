import { describe, expect, it } from "@effect/vitest";
import { binomialAtLeast, binomialAtMost, clopperPearsonUpper } from "@kernel/kernel/rules/stats";

// Expected figures are literals copied from the design (AD-24, the numbers section of the detailed design) and from
// the plan's independent reference: exact rationals in Python, printed at 50 digits. They are kept as strings so no
// digit is lost to a lint rule before parsing; never take them from this module's output.

/** Asserts agreement to `digits` significant digits: within half a unit of the last digit, relative to `expected`. */
const expectSignificant = (actual: number, expected: string, digits = 12): void => {
  const want = Number(expected);
  expect(Number.isFinite(actual)).toBe(true);
  const unit = 10 ** (Math.floor(Math.log10(Math.abs(want))) - (digits - 1));
  expect(Math.abs(actual - want)).toBeLessThanOrEqual(unit / 2);
};

/** Smallest k with P(X ≥ k; judged, rate) below `chance`: the alarm count for a window of `judged` receipts. */
const alarmCount = (judged: number, rate: number, chance: number): number => {
  let k = 0;
  while (binomialAtLeast(k, judged, rate) >= chance) k++;
  return k;
};

/** The gate's four looks: judged receipts and the most wrong acceptances that still pass there. */
const looks: ReadonlyArray<readonly [judged: number, wrong: number]> = [
  [437, 0],
  [636, 1],
  [810, 2],
  [971, 3],
];

/**
 * The chance that a student at a true wrong-acceptance rate passes at one of the looks: first passage over the looks.
 * Tracks the distribution of wrong acceptances among students not yet passed. A count above the last look's limit can
 * never pass, so only counts 0 to 3 are kept. Each step's increments come from this module's tails.
 */
const passRate = (rate: number): number => {
  const maxWrong = looks[looks.length - 1]?.[1] ?? 0;
  let notPassed: Array<number> = [1, ...Array.from({ length: maxWrong }, () => 0)];
  let passed = 0;
  let judgedSoFar = 0;
  for (const [judged, wrong] of looks) {
    const added = judged - judgedSoFar;
    const increment = Array.from(
      { length: maxWrong + 1 },
      (_, j) => binomialAtMost(j, added, rate) - binomialAtMost(j - 1, added, rate),
    );
    const next = Array.from({ length: maxWrong + 1 }, (_, x) => {
      let mass = 0;
      for (let j = 0; j <= x; j++) mass += (notPassed[x - j] ?? 0) * (increment[j] ?? 0);
      return mass;
    });
    for (let x = 0; x <= wrong; x++) {
      passed += next[x] ?? 0;
      next[x] = 0;
    }
    notPassed = next;
    judgedSoFar = judged;
  }
  return passed;
};

describe("REQ-398: binomial tails to 12 significant digits", () => {
  it("computes a tail over 971 terms: P(X ≥ 1; 971, 1%)", () => {
    expectSignificant(binomialAtLeast(1, 971, 0.01), "0.99994222047673062750941917423364948560018849702796");
  });

  it("gives both tails at the fourth look", () => {
    expectSignificant(binomialAtMost(3, 971, 0.01), "0.012458764377615842384878186404511843846255991889912");
    expectSignificant(binomialAtLeast(4, 971, 0.01), "0.98754123562238415761512181359548815615374400811009");
  });

  it("handles coefficients that overflow a naive factorial", () => {
    expectSignificant(binomialAtMost(485, 971, 0.5), "0.5");
  });

  it("gives the alarm's chances at 60 and 300 judged", () => {
    expectSignificant(binomialAtLeast(3, 60, 0.01), "0.022420164788835403566358928193108037618661464867936");
    expectSignificant(binomialAtLeast(7, 300, 0.01), "0.032750946402779059639237264336476021596561912478024");
  });

  it("finds each of the four looks the smallest count at or under 1.25% at a true rate of 1%", () => {
    for (const [judged, wrong] of looks) {
      expect(binomialAtMost(wrong, judged, 0.01)).toBeLessThanOrEqual(0.0125);
      expect(binomialAtMost(wrong, judged - 1, 0.01)).toBeGreaterThan(0.0125);
    }
  });
});

describe("REQ-398: one-sided Clopper-Pearson upper bound to 12 significant digits", () => {
  it("bounds 0 wrong in 437 at 95% by about 0.68%", () => {
    const bound = clopperPearsonUpper(0, 437, 0.95);
    expectSignificant(bound, "0.006831779156122531649868868861212858413912424596535");
    expectSignificant(bound, "0.00683177915612253164986886886121285841391242459653");
  });

  it("bounds nonzero counts of wrong acceptances", () => {
    expectSignificant(clopperPearsonUpper(3, 971, 0.95), "0.0079657006805151152083965733263469265161433076892745");
    expectSignificant(clopperPearsonUpper(10, 250, 0.95), "0.06690426305497834868815054675886542786281269242987");
  });
});

describe("REQ-399: the alarm counts", () => {
  it("fires at 3, 4, 5, 6 and 7 wrong acceptances for 60 to 300 judged", () => {
    expect([60, 120, 180, 240, 300].map((judged) => alarmCount(judged, 0.01, 0.05))).toEqual([3, 4, 5, 6, 7]);
  });

  it("fires at 11 for 600 judged and 19 for 1,200", () => {
    expect([600, 1200].map((judged) => alarmCount(judged, 0.01, 0.05))).toEqual([11, 19]);
  });
});

describe("REQ-399: pass rates over the four looks", () => {
  it("passes a student at a true 1% 3.0% of the time", () => {
    const rate = passRate(0.01);
    expectSignificant(rate, "0.02953964412476447890879219099833926105039", 9);
    expect((rate * 100).toFixed(2)).toBe("2.95");
    expect((rate * 100).toFixed(1)).toBe("3.0");
  });

  it("passes a student at a true 0.2% 89.1% of the time", () => {
    const rate = passRate(0.002);
    expectSignificant(rate, "0.8908429383363640930031789574295320161649", 9);
    expect((rate * 100).toFixed(2)).toBe("89.08");
    expect((rate * 100).toFixed(1)).toBe("89.1");
  });
});

describe("INV-14: edges and the domain", () => {
  it("is exact at a rate of 0 or 1", () => {
    expect(binomialAtMost(0, 10, 0)).toBe(1);
    expect(binomialAtLeast(1, 10, 0)).toBe(0);
    expect(binomialAtLeast(0, 10, 0)).toBe(1);
    expect(binomialAtMost(9, 10, 1)).toBe(0);
    expect(binomialAtMost(10, 10, 1)).toBe(1);
    expect(binomialAtLeast(10, 10, 1)).toBe(1);
    expect(binomialAtLeast(11, 10, 1)).toBe(0);
  });

  it("is exact outside 0..n", () => {
    expect(binomialAtMost(-1, 10, 0.3)).toBe(0);
    expect(binomialAtLeast(-1, 10, 0.3)).toBe(1);
    expect(binomialAtMost(10, 10, 0.3)).toBe(1);
    expect(binomialAtMost(11, 10, 0.3)).toBe(1);
    expect(binomialAtLeast(11, 10, 0.3)).toBe(0);
    expect(binomialAtMost(0, 0, 0.3)).toBe(1);
    expect(binomialAtLeast(1, 0, 0.3)).toBe(0);
  });

  it("bounds at 1 when every judged receipt is wrong", () => {
    expect(clopperPearsonUpper(5, 5, 0.95)).toBe(1);
    expect(clopperPearsonUpper(0, 0, 0.95)).toBe(1);
  });

  it("gives no NaN at the far ends of the tails", () => {
    for (const value of [
      binomialAtLeast(971, 971, 0.01),
      binomialAtMost(0, 971, 0.99),
      binomialAtMost(970, 971, 0.01),
      binomialAtLeast(1, 971, 1e-300),
      clopperPearsonUpper(970, 971, 0.95),
    ]) {
      expect(Number.isNaN(value)).toBe(false);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(1);
    }
  });

  it("throws a RangeError for an argument outside the domain", () => {
    expect(() => binomialAtMost(1.5, 10, 0.1)).toThrow(RangeError);
    expect(() => binomialAtLeast(1, 10.5, 0.1)).toThrow(RangeError);
    expect(() => binomialAtMost(1, -1, 0.1)).toThrow(RangeError);
    expect(() => binomialAtMost(1, 10, -0.1)).toThrow(RangeError);
    expect(() => binomialAtLeast(1, 10, 1.1)).toThrow(RangeError);
    expect(() => binomialAtLeast(1, 10, Number.NaN)).toThrow(RangeError);
    expect(() => clopperPearsonUpper(1, 10, 0)).toThrow(RangeError);
    expect(() => clopperPearsonUpper(1, 10, 1)).toThrow(RangeError);
    expect(() => clopperPearsonUpper(1.5, 10, 0.95)).toThrow(RangeError);
    expect(() => clopperPearsonUpper(11, 10, 0.95)).toThrow(RangeError);
    expect(() => clopperPearsonUpper(-1, 10, 0.95)).toThrow(RangeError);
  });
});
