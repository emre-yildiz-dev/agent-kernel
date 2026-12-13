/**
 * The burn-in sampling rate of an earned kind (AD-14, AD-15; REQ-167).
 *
 * A newly earned kind is sampled at a high rate that steps down as judged evidence accumulates (H21). The rate is a
 * step function of the number of the kind's jobs judged since it was earned: the first step whose `untilJudged`
 * exceeds the count gives its percent, and past the last step the rate is `thenPercent`. With the default setting
 * that is 25% until 300 judged, 10% until 600, then 5%.
 *
 * The rule takes the burn-in setting and the count only. It is generic: it names no outcome and no pack.
 *
 * Pure (INV-14): values in, values out, no import. An argument outside the domain is a defect and throws a
 * `RangeError`.
 *
 * @module
 */

/** The burn-in setting: steps by judged count since the kind was earned, then the rate after the last step. */
export interface BurnIn {
  readonly steps: ReadonlyArray<{ readonly untilJudged: number; readonly percent: number }>;
  readonly thenPercent: number;
}

const assertPercent = (name: string, value: number): void => {
  if (!Number.isSafeInteger(value) || value < 0 || value > 100) {
    throw new RangeError(`${name} must be an integer in [0, 100], got ${value}`);
  }
};

const assertBurnIn = (burnIn: BurnIn): void => {
  let previous = 0;
  burnIn.steps.forEach((step, i) => {
    if (!Number.isSafeInteger(step.untilJudged) || step.untilJudged <= previous) {
      throw new RangeError(
        `step ${i}: untilJudged must be an integer above ${previous}, so the steps strictly ascend, got ${step.untilJudged}`,
      );
    }
    assertPercent(`step ${i}: percent`, step.percent);
    previous = step.untilJudged;
  });
  assertPercent("thenPercent", burnIn.thenPercent);
};

/**
 * The sampling rate, in percent, of an earned kind with `judgedSinceEarned` jobs judged since it was earned.
 *
 * @throws RangeError when `judgedSinceEarned` is not a non-negative integer, a step's `untilJudged` is not a positive
 * integer above the previous step's, or a percent is not an integer in [0, 100].
 */
export const samplingRate = (burnIn: BurnIn, judgedSinceEarned: number): number => {
  assertBurnIn(burnIn);
  if (!Number.isSafeInteger(judgedSinceEarned) || judgedSinceEarned < 0) {
    throw new RangeError(`judgedSinceEarned must be a non-negative integer, got ${judgedSinceEarned}`);
  }
  const step = burnIn.steps.find((s) => judgedSinceEarned < s.untilJudged);
  return step === undefined ? burnIn.thenPercent : step.percent;
};
