/**
 * The golden set's receipts (story 72, REQ-156, REQ-537): 30 synthetic receipts, five for each of six kinds, beyond
 * the `--count` receipts. Each golden profile is a merchant profile of the generator clamped to one amount band of the
 * simulation's policy, so every receipt it gives has the same kind (`band/clause/category`).
 *
 * The receipts are generated with `generateReceipts(..., goldenProfiles)` under the prefix `<prefix>G`, in ONE call,
 * so their receipt numbers stay unique. The draw among the six profiles is random, so the call is made long enough
 * that every kind has five, and the first five of each kind are kept: the same seed and prefix always give the same 30.
 *
 * Nothing here marks a job golden: the Job message never says so. The kernel learns it from the `goldenSet` setting
 * alone, whose value `goldenSetValue` assembles.
 */
import type { JobId } from "@kernel/domain/ids";
import type { Kind } from "@kernel/domain/vocabulary";
import {
  generateReceipts,
  type MerchantProfile,
  merchantProfiles,
  type SyntheticReceipt,
} from "../receipts/generate.js";
import { simPolicy } from "../receipts/policy.js";
import { stepNames } from "../receipts/steps.js";
import type { RightAnswerRow } from "../scripted/rightAnswers.js";

/** Kinds in the golden set, and receipts per kind (the architecture's default: 30 receipts, five per kind). */
export const GOLDEN_KINDS = 6;
export const GOLDEN_PER_KIND = 5;
export const GOLDEN_SIZE = GOLDEN_KINDS * GOLDEN_PER_KIND;

/** The first receipt total above the `up-to-1000` band of `simPolicy`, in minor units. */
const ABOVE_1000 = 100_001;
/** The top of the `1000-to-5000` band of `simPolicy`, in minor units. */
const UP_TO_5000 = 500_000;

const profileOf = (subKind: string): MerchantProfile => {
  const profile = merchantProfiles.find((p) => p.subKind === subKind);
  if (profile === undefined) throw new RangeError(`no merchant profile ${subKind}`);
  return profile;
};

/** Clamps a profile's amounts into `[min, max]`, and gives every golden profile the same weight. */
const clamped = (subKind: string, min: number, max: number): MerchantProfile => {
  const profile = profileOf(subKind);
  return {
    ...profile,
    minMinorUnits: Math.max(profile.minMinorUnits, min),
    maxMinorUnits: Math.min(profile.maxMinorUnits, max),
    weight: 1,
  };
};

/**
 * Six fixed golden profiles, each inside one band, so each gives one kind and no two give the same kind:
 * `up-to-1000/4.1/taxi`, `up-to-1000/4.1/public-transport`, `1000-to-5000/4.2/meal`, `up-to-1000/4.2/meal`,
 * `1000-to-5000/4.3/hotel`, `1000-to-5000/4.4/fuel`.
 */
export const goldenProfiles: ReadonlyArray<MerchantProfile> = [
  clamped("taxi-ride", 0, 100_000),
  clamped("transit-card", 0, 100_000),
  clamped("client-dinner", ABOVE_1000, UP_TO_5000),
  clamped("team-coffee", 0, 100_000),
  clamped("hotel-night", ABOVE_1000, UP_TO_5000),
  clamped("fuel-fill", ABOVE_1000, UP_TO_5000),
];

/** The longest single call the selection makes before it gives up (never reached with six equal weights). */
const MAX_DRAW = 3_840;

/** The prefix the golden receipts are generated under: the run's prefix and `G`. */
export const goldenPrefixOf = (prefix: string): string => `${prefix}G`;

/** What the golden receipts are generated with, besides the profiles. */
export interface GoldenOptions {
  readonly seed: number;
  /** The run's prefix; the golden receipts use `<prefix>G`. */
  readonly prefix: string;
  /** The receipt date, `YYYY-MM-DD`. */
  readonly from: string;
}

/**
 * The 30 golden receipts, five for each of the six kinds, in the order they were generated. Deterministic in its
 * options; throws a `RangeError` for options the generator refuses.
 */
export const goldenReceipts = (options: GoldenOptions): ReadonlyArray<SyntheticReceipt> => {
  // The generator draws receipt i from the same random sequence whatever `count` is, so a longer call only appends.
  for (let count = GOLDEN_SIZE * 2; count <= MAX_DRAW; count *= 2) {
    const all = generateReceipts(
      { seed: options.seed, count, prefix: goldenPrefixOf(options.prefix), from: options.from, days: 1 },
      goldenProfiles,
      simPolicy,
    );
    const byKind = new Map<string, number>();
    const kept = all.filter((receipt) => {
      const taken = byKind.get(receipt.row.kind) ?? 0;
      if (taken >= GOLDEN_PER_KIND) return false;
      byKind.set(receipt.row.kind, taken + 1);
      return true;
    });
    if (kept.length === GOLDEN_SIZE) return kept;
  }
  throw new RangeError("the golden profiles did not give five receipts of every kind");
};

/** A golden receipt the server accepted: its job id and its right answers. */
export interface SentGolden {
  readonly jobId: JobId;
  readonly row: RightAnswerRow;
}

/** One entry of the `goldenSet` setting: the job, its kind and its known answer (REQ-537). */
export interface GoldenEntry {
  readonly jobId: JobId;
  readonly kind: Kind;
  readonly answer: string;
}

/** The right outcome of a row: its decide step's right answer's `outcome`. Throws when the row holds none. */
const answerOf = (row: RightAnswerRow): string => {
  const right = row.answers[stepNames.decide]?.right as { readonly outcome?: unknown } | null | undefined;
  const outcome = right?.outcome;
  if (typeof outcome !== "string" || outcome === "") {
    throw new RangeError(`receipt ${row.receiptNumber} has no right outcome`);
  }
  return outcome;
};

/**
 * The value of the `goldenSet` setting for the sent golden receipts. The ONE place the value is assembled: every
 * entry's kind and answer come from the simulation's right answers.
 */
export const goldenSetValue = (sent: ReadonlyArray<SentGolden>): ReadonlyArray<GoldenEntry> =>
  sent.map(({ jobId, row }) => ({ jobId, kind: row.kind, answer: answerOf(row) }));
