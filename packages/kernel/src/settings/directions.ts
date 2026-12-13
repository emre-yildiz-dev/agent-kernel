/**
 * The direction each setting declares to the `loosens` rule (story 23, REQ-450, AD-13). The table is story 29's
 * proposal as the architect confirmed it line by line (architecture 1.5.9). Its principle: a change loosens a check
 * when it lets more work through with less human or teacher involvement, or with less evidence.
 *
 * Typed over every key of `SettingValues`, so a setting added without a line is a compile error. Stories 60 (the
 * second person) and 74 (the message path) read it through `declarationOf`.
 */
import type { SettingDeclaration } from "../rules/loosens.js";
import type { SettingValues } from "./SettingValues.js";

export const settingDirections: { readonly [K in keyof SettingValues]: SettingDeclaration } = {
  // A lower threshold lets more items through intake.
  intakeThreshold: { direction: "stricter-when-higher" },
  // Lower rates or earlier steps mean less finance sampling.
  burnIn: { direction: "stricter-when-higher" },
  // A lower share means fewer mixed-in checks.
  mixedInPercent: { direction: "stricter-when-higher" },
  // A smaller queue means fewer human judgements; raising it tightens.
  queueCapacity: { direction: "stricter-when-higher" },
  // A larger window counts older evidence.
  rollingWindowDays: { direction: "stricter-when-lower" },
  // A larger cap lets more kinds answer without the teacher.
  earnedKindsCap: { direction: "stricter-when-lower" },
  // A larger capacity puts off distillation and its review.
  precedentCapacity: { direction: "stricter-when-lower" },
  // A higher cap allows more real spend.
  dailyCapMicroUsd: { direction: "stricter-when-lower" },
  // A higher budget lets a run spend more.
  runBudgets: { direction: "stricter-when-lower" },
  // A longer timeout lets a call spend more.
  callTimeouts: { direction: "stricter-when-lower" },
  // More retries mean more spend on a failing provider.
  transientRetries: { direction: "stricter-when-lower" },
  // A longer wait delays the hand-off to a person.
  watchdogMinutes: { direction: "stricter-when-lower" },
  // A larger limit accepts more input.
  imageMaxBytes: { direction: "stricter-when-lower" },
  // A lower per-image estimate lets a larger prompt past the budget's pre-call refusal.
  imageEstimateTokens: { direction: "stricter-when-higher" },
  // A larger cap hands the analyst more rows.
  questionRowCap: { direction: "stricter-when-lower" },
  // A higher limit allows more questions and more spend.
  questionsPerDay: { direction: "stricter-when-lower" },
  // The owner: naming a kind as being earned loosens nothing; it draws only on capacity earned kinds leave.
  kindsBeingEarned: { direction: "never-loosens" },
  // The golden set's content has no direction: one operator applies it.
  goldenSet: { direction: "never-loosens" },
};
