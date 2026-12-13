import { describe, expect, it } from "@effect/vitest";
import { type BurnIn, samplingRate } from "@kernel/kernel/rules/samplingRate";
import { defaultSettingValues } from "@kernel/kernel/settings/SettingValues";

// The default burn-in, as a literal copied from the architecture's defaults table: 25% until 300 judged since the
// kind was earned, 10% until 600, then 5%.
const literalBurnIn: BurnIn = {
  steps: [
    { untilJudged: 300, percent: 25 },
    { untilJudged: 600, percent: 10 },
  ],
  thenPercent: 5,
};

const counts = [0, 299, 300, 599, 600] as const;
const rates = [25, 25, 10, 10, 5] as const;

describe("samplingRate (REQ-167)", () => {
  it("gives 25, 25, 10, 10, 5 for 0, 299, 300, 599, 600 judged", () => {
    expect(counts.map((n) => samplingRate(literalBurnIn, n))).toStrictEqual(rates);
  });

  it("gives the same with the default setting value", () => {
    expect(counts.map((n) => samplingRate(defaultSettingValues.burnIn, n))).toStrictEqual(rates);
  });

  it("gives thenPercent well past the last step and when there are no steps", () => {
    expect(samplingRate(literalBurnIn, 10_000)).toBe(5);
    expect(samplingRate({ steps: [], thenPercent: 7 }, 0)).toBe(7);
  });

  it("throws a RangeError for a negative or fractional judged count", () => {
    expect(() => samplingRate(literalBurnIn, -1)).toThrow(RangeError);
    expect(() => samplingRate(literalBurnIn, 1.5)).toThrow(RangeError);
    expect(() => samplingRate(literalBurnIn, Number.NaN)).toThrow(RangeError);
  });

  it("throws a RangeError when the steps do not strictly ascend", () => {
    const descending: BurnIn = {
      steps: [
        { untilJudged: 600, percent: 10 },
        { untilJudged: 300, percent: 25 },
      ],
      thenPercent: 5,
    };
    const equal: BurnIn = {
      steps: [
        { untilJudged: 300, percent: 25 },
        { untilJudged: 300, percent: 10 },
      ],
      thenPercent: 5,
    };
    expect(() => samplingRate(descending, 0)).toThrow(RangeError);
    expect(() => samplingRate(equal, 0)).toThrow(RangeError);
    expect(() => samplingRate({ steps: [{ untilJudged: 0, percent: 25 }], thenPercent: 5 }, 0)).toThrow(RangeError);
  });

  it("throws a RangeError for a percent outside [0, 100]", () => {
    expect(() => samplingRate({ steps: [{ untilJudged: 10, percent: 101 }], thenPercent: 5 }, 0)).toThrow(RangeError);
    expect(() => samplingRate({ steps: [], thenPercent: -1 }, 0)).toThrow(RangeError);
  });
});
