/**
 * Statistics are one tested module (AD-24, INV-27).
 *
 * The exact binomial tails and the one-sided Clopper-Pearson upper bound that the promotion gate, the alarm and the
 * evals screen use. Every tail or bound the kernel computes comes from here, so no two pieces of code can compute one
 * differently.
 *
 * The arithmetic is plain and in log space, so a sum of 971 terms neither underflows nor overflows, and it uses no
 * library. Each tail sums the requested side directly, never as one minus its complement.
 *
 * Limit (AD-24): the arithmetic assumes independent receipts and one true rate. The judged pool is reused across
 * versions and is not a random sample.
 *
 * Pure (INV-14): numbers in, numbers out, no import. An argument outside the domain is a defect and throws a
 * `RangeError`.
 *
 * @module
 */

const assertCount = (name: string, value: number): void => {
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`${name} must be an integer, got ${value}`);
  }
};

const assertTrials = (name: string, value: number): void => {
  assertCount(name, value);
  if (value < 0) {
    throw new RangeError(`${name} must not be negative, got ${value}`);
  }
};

const assertProbability = (p: number): void => {
  if (!(p >= 0 && p <= 1)) {
    throw new RangeError(`p must lie in [0, 1], got ${p}`);
  }
};

/** Running sum with Neumaier's compensation, so hundreds of terms keep their last digits. */
const compensatedSum = (terms: ReadonlyArray<number>): number => {
  let sum = 0;
  let compensation = 0;
  for (const term of terms) {
    const next = sum + term;
    compensation += Math.abs(sum) >= Math.abs(term) ? sum - next + term : term - next + sum;
    sum = next;
  }
  return sum + compensation;
};

/** log C(n, k) as the sum of log((n − j + i) / i) for i = 1..j, with j = min(k, n − k). */
const logChoose = (n: number, k: number): number => {
  const j = Math.min(k, n - k);
  const terms: Array<number> = [];
  for (let i = 1; i <= j; i++) {
    terms.push(Math.log1p((n - j) / i));
  }
  return compensatedSum(terms);
};

/**
 * P(lo ≤ X ≤ hi) for X ~ Binomial(n, p), with 0 < p < 1 and 0 ≤ lo ≤ hi ≤ n.
 *
 * The probability mass is unimodal, so the largest term inside [lo, hi] is the one nearest the mode. That term is
 * computed directly in log space, and the others follow outward from it by the ratio of neighbouring terms. Each
 * term is summed relative to the largest (log-sum-exp), and a walk stops once its terms fall below what a double
 * can hold beside it.
 */
const sumRange = (lo: number, hi: number, n: number, p: number): number => {
  const logP = Math.log(p);
  const logQ = Math.log1p(-p);
  const logOdds = logP - logQ;
  const mode = Math.min(n, Math.floor((n + 1) * p));
  const anchor = Math.min(hi, Math.max(lo, mode));
  const logAnchor = logChoose(n, anchor) + anchor * logP + (n - anchor) * logQ;

  // Terms far below the largest add nothing a double can show: exp(-745) is the smallest positive double.
  const negligible = -745;
  const relative: Array<number> = [1];

  // Downward: term(i − 1) = term(i) · i / (n − i + 1) · q / p.
  let logTerm = 0;
  for (let i = anchor; i > lo; i--) {
    logTerm += Math.log(i / (n - i + 1)) - logOdds;
    if (logTerm < negligible) break;
    relative.push(Math.exp(logTerm));
  }

  // Upward: term(i + 1) = term(i) · (n − i) / (i + 1) · p / q.
  logTerm = 0;
  for (let i = anchor; i < hi; i++) {
    logTerm += Math.log((n - i) / (i + 1)) + logOdds;
    if (logTerm < negligible) break;
    relative.push(Math.exp(logTerm));
  }

  // Smallest first, so the large terms do not swallow the small ones.
  relative.sort((a, b) => a - b);
  const result = Math.exp(logAnchor) * compensatedSum(relative);
  return Math.min(1, Math.max(0, result));
};

/**
 * P(X ≤ k) for X ~ Binomial(n, p): the chance of at most `k` wrong acceptances in `n` judged receipts at a true
 * wrong-acceptance rate `p`.
 *
 * @throws RangeError when `k` or `n` is not an integer, `n` is negative, or `p` lies outside [0, 1].
 */
export const binomialAtMost = (k: number, n: number, p: number): number => {
  assertCount("k", k);
  assertTrials("n", n);
  assertProbability(p);
  if (k < 0) return 0;
  if (k >= n) return 1;
  if (p === 0) return 1;
  if (p === 1) return 0;
  return sumRange(0, k, n, p);
};

/**
 * P(X ≥ k) for X ~ Binomial(n, p): the chance of at least `k` wrong acceptances in `n` judged receipts at a true
 * wrong-acceptance rate `p`.
 *
 * @throws RangeError when `k` or `n` is not an integer, `n` is negative, or `p` lies outside [0, 1].
 */
export const binomialAtLeast = (k: number, n: number, p: number): number => {
  assertCount("k", k);
  assertTrials("n", n);
  assertProbability(p);
  if (k <= 0) return 1;
  if (k > n) return 0;
  if (p === 0) return 0;
  if (p === 1) return 1;
  return sumRange(k, n, n, p);
};

/** Halvings of [0, 1]; past about 60 the interval is one double wide and further steps change nothing. */
const bisectionSteps = 100;

/**
 * The one-sided Clopper-Pearson upper bound on a wrong-acceptance rate: the largest rate `p` at which `wrong` or fewer
 * wrong acceptances in `judged` receipts still have a chance of at least 1 − `confidence`. With every judged receipt
 * wrong, the bound is 1.
 *
 * Found by bisection on {@link binomialAtMost} over [0, 1] with a fixed number of steps.
 *
 * @throws RangeError when `wrong` or `judged` is not an integer, `wrong` lies outside [0, `judged`], or `confidence`
 * lies outside (0, 1).
 */
export const clopperPearsonUpper = (wrong: number, judged: number, confidence: number): number => {
  assertTrials("judged", judged);
  assertTrials("wrong", wrong);
  if (wrong > judged) {
    throw new RangeError(`wrong must not exceed judged, got ${wrong} of ${judged}`);
  }
  if (!(confidence > 0 && confidence < 1)) {
    throw new RangeError(`confidence must lie in (0, 1), got ${confidence}`);
  }
  if (wrong === judged) return 1;
  const alpha = 1 - confidence;
  let lo = 0;
  let hi = 1;
  for (let step = 0; step < bisectionSteps; step++) {
    const mid = (lo + hi) / 2;
    if (binomialAtMost(wrong, judged, mid) >= alpha) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return lo;
};
