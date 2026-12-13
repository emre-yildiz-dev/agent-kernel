/**
 * The seed's judged history (story 52, REQ-203, REQ-290; architecture, "Seed history"): about 700 synthetic receipts,
 * 600 of them of the drill's kind `1000-to-5000/4.4/fuel` and about 540 of those acceptable. A rare sub-kind of the
 * kind, fuel paid with a card's bonus points, is 2% of it, and each of its seed receipts is acceptable.
 *
 * The receipts come from single-profile calls of the generator, each under its own prefix, so the composition is exact
 * whatever the random draw does:
 *
 * - `<prefix>K`: the kind's main sub-kind, the generator's `fuel-fill` clamped to the band `1000-to-5000`;
 * - `<prefix>W`: the weak sub-kind, every receipt acceptable;
 * - `<prefix>X`: the weak sub-kind, every receipt reject-deserving (`wrongAcceptances` of them; none by default);
 * - `<prefix>O`: the other kinds, the generator's profiles but `fuel-fill`, at their own weights.
 *
 * None of them is `<prefix>G`, the golden set's. The weak sub-kind's profile is not added to `merchantProfiles`: that
 * would shift every deterministic draw of the generator. It prints the same merchant as `fuel-fill`, so a warm-up
 * receipt of the main sub-kind makes its merchant seen too, and its wrong decision always accepts (`wrongOutcome`).
 *
 * The receipts are split into a warm-up, the first receipt of each merchant, and the bulk. Jobs of a new merchant that
 * arrive together stay unseen, and their replay passes up; the seed sends the warm-up and waits for its decisions
 * before it sends the bulk, so only the warm-up's receipts are lost to the gate.
 */
import { Kind } from "@kernel/domain/vocabulary";
import {
  generateReceipts,
  type MerchantProfile,
  merchantProfiles,
  type SyntheticReceipt,
} from "../receipts/generate.js";
import { stepNames } from "../receipts/steps.js";
import type { RightAnswerRow } from "../scripted/rightAnswers.js";

/** The kind the drill earns and demotes: fuel between 1,000 and 5,000 TRY, clause 4.4. */
export const DRILL_KIND = Kind.make("1000-to-5000/4.4/fuel");

/** The rare sub-kind of the drill's kind that a weak student version gets wrong. */
export const WEAK_SUB_KIND = "fuel-bonus-points";

/** The drill kind's main sub-kind: the generator's fuel profile. */
export const MAIN_SUB_KIND = "fuel-fill";

/** What the seed loads. */
export interface SeedShape {
  /** Receipts of the drill's kind, the weak sub-kind's included. */
  readonly kindCount: number;
  /** Receipts of the other kinds. */
  readonly otherCount: number;
  /** Percent of the main sub-kind's receipts whose right decision is accept. */
  readonly kindAcceptablePercent: number;
  /** The weak sub-kind's share of the kind, in percent. */
  readonly subKindPercent: number;
  /** Receipts of the weak sub-kind whose right decision is reject: each one a wrong acceptance of the weak version. */
  readonly wrongAcceptances: number;
}

/** The architecture's seed history: 700 receipts, 600 of the kind, about 540 acceptable, 12 of the sub-kind. */
export const defaultShape: SeedShape = {
  kindCount: 600,
  otherCount: 100,
  kindAcceptablePercent: 90,
  subKindPercent: 2,
  wrongAcceptances: 0,
};

/** The weak sub-kind's receipts: its share of the kind, rounded, and at least the reject-deserving ones. */
export const subKindCountOf = (shape: SeedShape): number =>
  Math.max(Math.round((shape.kindCount * shape.subKindPercent) / 100), shape.wrongAcceptances);

/** The first receipt total above the `up-to-1000` band of the simulation's policy, in minor units. */
const ABOVE_1000 = 100_001;
/** The top of the `1000-to-5000` band, in minor units. */
const UP_TO_5000 = 500_000;
const MAX_SEED = 4_294_967_295;

const fuelFill = (): MerchantProfile => {
  const profile = merchantProfiles.find((p) => p.subKind === MAIN_SUB_KIND);
  if (profile === undefined) throw new RangeError(`no merchant profile ${MAIN_SUB_KIND}`);
  return profile;
};

/** The main sub-kind, clamped to the drill kind's band, at `acceptablePercent`. */
export const mainProfile = (acceptablePercent: number): MerchantProfile => {
  const profile = fuelFill();
  return {
    ...profile,
    minMinorUnits: Math.max(profile.minMinorUnits, ABOVE_1000),
    maxMinorUnits: Math.min(profile.maxMinorUnits, UP_TO_5000),
    acceptablePercent,
    weight: 1,
  };
};

/**
 * The weak sub-kind at `acceptablePercent`: fuel paid with a card's bonus points, at the main sub-kind's station and in
 * the drill kind's band. A wrong decision on it always accepts. Story 53 grows it with its own share of rejections.
 */
export const weakSubKindProfile = (acceptablePercent: number): MerchantProfile => ({
  ...mainProfile(acceptablePercent),
  subKind: WEAK_SUB_KIND,
  wrongOutcome: "accept",
});

/** The other kinds: the generator's profiles but the drill kind's, at their own weights. */
export const otherProfiles: ReadonlyArray<MerchantProfile> = merchantProfiles.filter(
  (profile) => profile.subKind !== MAIN_SUB_KIND,
);

/** The seed's receipts: the warm-up (one per merchant), the bulk (the rest), and all of them in order. */
export interface SeedHistory {
  readonly warmUp: ReadonlyArray<SyntheticReceipt>;
  readonly bulk: ReadonlyArray<SyntheticReceipt>;
  readonly all: ReadonlyArray<SyntheticReceipt>;
}

const validate = (shape: SeedShape): void => {
  const counts = [shape.kindCount, shape.otherCount, shape.wrongAcceptances];
  if (!counts.every((count) => Number.isInteger(count) && count >= 0)) {
    throw new RangeError("counts must be non-negative integers");
  }
  for (const percent of [shape.kindAcceptablePercent, shape.subKindPercent]) {
    if (!Number.isInteger(percent) || percent < 0 || percent > 100) {
      throw new RangeError("percentages must be integers from 0 to 100");
    }
  }
  if (subKindCountOf(shape) > shape.kindCount) throw new RangeError("the sub-kind cannot outnumber its kind");
};

/**
 * The seed history for `shape`, generated from `seed` under `prefix`, dated `from` (`YYYY-MM-DD`). Deterministic in its
 * arguments; throws a `RangeError` for a shape or options the generator refuses.
 */
export const seedHistory = (shape: SeedShape, seed: number, prefix: string, from: string): SeedHistory => {
  validate(shape);
  const subKind = subKindCountOf(shape);
  const call = (offset: number, suffix: string, count: number, profile: ReadonlyArray<MerchantProfile>) =>
    generateReceipts(
      { seed: (seed + offset) % (MAX_SEED + 1), count, prefix: `${prefix}${suffix}`, from, days: 1 },
      profile,
    );
  const all = [
    ...call(0, "K", shape.kindCount - subKind, [mainProfile(shape.kindAcceptablePercent)]),
    ...call(1, "W", subKind - shape.wrongAcceptances, [weakSubKindProfile(100)]),
    ...call(2, "X", shape.wrongAcceptances, [weakSubKindProfile(0)]),
    ...call(3, "O", shape.otherCount, otherProfiles),
  ];
  const merchants = new Set<string>();
  const warmUp: Array<SyntheticReceipt> = [];
  const bulk: Array<SyntheticReceipt> = [];
  for (const receipt of all) {
    const merchant = receipt.fields.merchant.taxNumber;
    if (merchants.has(merchant)) bulk.push(receipt);
    else {
      merchants.add(merchant);
      warmUp.push(receipt);
    }
  }
  return { warmUp, bulk, all };
};

/** The right outcome of a receipt's row: its decide step's right answer's `outcome`, if it has one. */
export const rightOutcomeOf = (row: RightAnswerRow): string | undefined => {
  const right = row.answers[stepNames.decide]?.right as { readonly outcome?: unknown } | null | undefined;
  return typeof right?.outcome === "string" ? right.outcome : undefined;
};

/** What the seed loads, counted: all receipts, those of the kind, its acceptable ones, the sub-kind and its acceptable. */
export interface Composition {
  readonly receipts: number;
  readonly kind: number;
  readonly kindAcceptable: number;
  readonly subKind: number;
  readonly subKindAcceptable: number;
}

/** Counts the composition of `receipts` by their right answers. */
export const compositionOf = (receipts: ReadonlyArray<SyntheticReceipt>): Composition => {
  const ofKind = receipts.filter((receipt) => receipt.row.kind === DRILL_KIND);
  const acceptable = (receipt: SyntheticReceipt) => rightOutcomeOf(receipt.row) === "accept";
  const ofSubKind = ofKind.filter((receipt) => receipt.row.subKind === WEAK_SUB_KIND);
  return {
    receipts: receipts.length,
    kind: ofKind.length,
    kindAcceptable: ofKind.filter(acceptable).length,
    subKind: ofSubKind.length,
    subKindAcceptable: ofSubKind.filter(acceptable).length,
  };
};

/** `seed receipts <n> kind <k> acceptable <a> sub-kind <s> acceptable <sa>`: the composition line. */
export const compositionLine = (c: Composition): string =>
  `seed receipts ${c.receipts} kind ${c.kind} acceptable ${c.kindAcceptable} sub-kind ${c.subKind} acceptable ${c.subKindAcceptable}`;
