/**
 * The outcome of a judged job (AD-14, AD-23 rule 8; REQ-171, REQ-383).
 *
 * A judge's verdict on a job either agrees with the decision the kernel issued or reverses it. A reversal is counted
 * only when it is the pack's counted error: the one issued outcome and judged outcome the alarm counts. The rule is
 * generic: it takes the pack's outcome set and counted error as an argument, and any `DomainPack` satisfies that
 * argument structurally.
 *
 * Receipt reading (documented, not coded): with the receipt pack the counted reversal is a wrong acceptance and the
 * other reversal is a wrong rejection.
 *
 * Pure (INV-14): values in, values out, no import. An argument outside the domain is a defect and throws a
 * `RangeError`.
 *
 * @module
 */

/** The part of a pack the outcome rules read: its outcome set and the error the alarm counts. */
export interface OutcomeSet<O extends string> {
  /** The outcome set of a decision. */
  readonly outcomes: readonly [O, ...Array<O>];
  /** The error the alarm counts: an issued outcome that the judge's verdict reverses. */
  readonly countedError: { readonly issued: O; readonly judged: O };
}

/** A verdict that agrees with the issued outcome, or one that reverses it, counted only for the pack's counted error. */
export type VerdictOutcome<O extends string> =
  | { readonly _tag: "Agree"; readonly outcome: O }
  | { readonly _tag: "Reversed"; readonly issued: O; readonly judged: O; readonly counted: boolean };

/**
 * Throws a `RangeError` when `value` is not one of the set's outcomes.
 *
 * @throws RangeError when `value` lies outside `set.outcomes`.
 */
export const assertOutcome = <O extends string>(set: OutcomeSet<O>, name: string, value: string): void => {
  if (!(set.outcomes as ReadonlyArray<string>).includes(value)) {
    throw new RangeError(`${name} must be one of ${set.outcomes.join(", ")}, got ${value}`);
  }
};

/**
 * Throws a `RangeError` when the set is malformed: a counted-error side outside the outcomes, or both sides equal.
 *
 * @throws RangeError when the counted error is not a reversal inside the outcome set.
 */
export const assertOutcomeSet = <O extends string>(set: OutcomeSet<O>): void => {
  assertOutcome(set, "the counted error's issued outcome", set.countedError.issued);
  assertOutcome(set, "the counted error's judged outcome", set.countedError.judged);
  if (set.countedError.issued === set.countedError.judged) {
    throw new RangeError(`the counted error's two sides must differ, got ${set.countedError.issued} twice`);
  }
};

/**
 * The outcome of a verdict on a job whose issued decision was `issued`: agree when the two are equal, else a reversal,
 * counted only when it is the set's counted error.
 *
 * @throws RangeError when `issued` or `verdict` lies outside the set's outcomes, a counted-error side lies outside
 * them, or the counted error's two sides are equal.
 */
export const outcome = <O extends string>(
  set: OutcomeSet<O>,
  issued: NoInfer<O>,
  verdict: NoInfer<O>,
): VerdictOutcome<O> => {
  assertOutcomeSet(set);
  assertOutcome(set, "issued", issued);
  assertOutcome(set, "verdict", verdict);
  if (issued === verdict) return { _tag: "Agree", outcome: issued };
  const counted = issued === set.countedError.issued && verdict === set.countedError.judged;
  return { _tag: "Reversed", issued, judged: verdict, counted };
};
