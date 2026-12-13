/**
 * The generator of synthetic receipts (story 34, REQ-155, INV-15). From a seed it builds each receipt's fields with
 * the receipt pack's Schemas, prints them on a PNG, and derives the right answers by the pack's rules under the
 * simulation's policy. It reads no clock and no `Math.random`: the caller gives the date range, and the same options
 * give the same bytes and rows.
 *
 * Every receipt is drawn from a merchant profile: a category from the pack's list, a registered class the policy
 * maps to a clause, a sub-kind, an amount range and the share of its receipts that are acceptable. The kind is
 * `rules.deriveKind` on the right fields, so every row has one.
 */
import { createHash } from "node:crypto";
import { ImageId } from "@kernel/domain/ids";
import { ReceiptDate, type ReceiptFields } from "@kernel/receipts/fields";
import type { DecisionProposal } from "@kernel/receipts/identities";
import type { Policy } from "@kernel/receipts/policy";
import { amountText, rules } from "@kernel/receipts/rules";
import { Schema } from "effect";
import type { RightAnswerRow } from "../scripted/rightAnswers.js";
import { renderReceiptImage } from "./image.js";
import { simPolicy } from "./policy.js";
import { decisionKeys, stepNames } from "./steps.js";
import { isUnclear, rulingFor } from "./unclear.js";

type Category = (typeof rules.categories)[number];

/** A merchant that prints receipts of one profile. */
interface Merchant {
  readonly name: string;
  readonly taxNumber: string;
}

/** Where a receipt comes from: what kind of spend, from whom, how much, and how often it is acceptable. */
export interface MerchantProfile {
  /** No `/`, `@`, `+` or whitespace: an error profile names it. */
  readonly subKind: string;
  readonly category: Category;
  /** A class the simulation's policy maps to a clause. */
  readonly merchantClass: string;
  readonly merchants: readonly [Merchant, ...Array<Merchant>];
  /** Inclusive range of the total, in TRY minor units. */
  readonly minMinorUnits: number;
  readonly maxMinorUnits: number;
  /** Percent of the profile's receipts whose right decision is accept. */
  readonly acceptablePercent: number;
  /** Relative frequency among the profiles. */
  readonly weight: number;
  /**
   * The outcome a wrong decision states (story 52). Absent: the other outcome than the right one. A profile whose wrong
   * decision always accepts sets `accept`: a model that answers it wrong accepts every receipt of the profile, and is
   * still right on those that should be accepted. It draws nothing: the generator's random sequence is unchanged.
   */
  readonly wrongOutcome?: DecisionProposal["outcome"];
}

export const merchantProfiles: ReadonlyArray<MerchantProfile> = [
  {
    subKind: "taxi-ride",
    category: "taxi",
    merchantClass: "taxi",
    merchants: [
      { name: "SARI TAKSI DURAGI", taxNumber: "4810235567" },
      { name: "MERKEZ TAKSI", taxNumber: "4810235568" },
    ],
    minMinorUnits: 8_000,
    maxMinorUnits: 60_000,
    acceptablePercent: 97,
    weight: 3,
  },
  {
    subKind: "transit-card",
    category: "public-transport",
    merchantClass: "public-transport",
    merchants: [{ name: "KENT KARTI YUKLEME", taxNumber: "4810300011" }],
    minMinorUnits: 2_000,
    maxMinorUnits: 50_000,
    acceptablePercent: 99,
    weight: 2,
  },
  {
    subKind: "client-dinner",
    category: "meal",
    merchantClass: "restaurant",
    merchants: [
      { name: "KIYI BOYU LOKANTA", taxNumber: "5920110042" },
      { name: "BOGAZ BALIK EVI", taxNumber: "5920110043" },
      { name: "ANADOLU SOFRASI", taxNumber: "5920110044" },
    ],
    minMinorUnits: 80_000,
    maxMinorUnits: 450_000,
    acceptablePercent: 85,
    weight: 4,
  },
  {
    subKind: "team-coffee",
    category: "meal",
    merchantClass: "cafe",
    merchants: [
      { name: "KOSE KAHVE", taxNumber: "5920220071" },
      { name: "MODA CAFE", taxNumber: "5920220072" },
    ],
    minMinorUnits: 5_000,
    maxMinorUnits: 40_000,
    acceptablePercent: 90,
    weight: 3,
  },
  {
    subKind: "hotel-night",
    category: "hotel",
    merchantClass: "hotel",
    merchants: [
      { name: "GRAND ANKARA OTEL", taxNumber: "6030330015" },
      { name: "IZMIR KORDON OTEL", taxNumber: "6030330016" },
    ],
    minMinorUnits: 150_000,
    maxMinorUnits: 900_000,
    acceptablePercent: 90,
    weight: 2,
  },
  {
    subKind: "fuel-fill",
    category: "fuel",
    merchantClass: "fuel-station",
    merchants: [{ name: "YOL PETROL", taxNumber: "7140440027" }],
    minMinorUnits: 50_000,
    maxMinorUnits: 300_000,
    acceptablePercent: 95,
    weight: 2,
  },
  {
    subKind: "city-parking",
    category: "parking",
    merchantClass: "parking",
    merchants: [{ name: "MERKEZ OTOPARK", taxNumber: "7140550038" }],
    minMinorUnits: 3_000,
    maxMinorUnits: 30_000,
    acceptablePercent: 97,
    weight: 2,
  },
  {
    subKind: "office-supplies",
    category: "stationery",
    merchantClass: "stationery",
    merchants: [{ name: "KALEM KIRTASIYE", taxNumber: "8250660049" }],
    minMinorUnits: 2_000,
    maxMinorUnits: 150_000,
    acceptablePercent: 92,
    weight: 1,
  },
  {
    subKind: "client-gift",
    category: "gift",
    merchantClass: "gift-shop",
    merchants: [{ name: "HEDIYE DUNYASI", taxNumber: "8250770050" }],
    minMinorUnits: 20_000,
    maxMinorUnits: 400_000,
    acceptablePercent: 75,
    weight: 1,
  },
];

/** What the generator is asked for. */
export interface GenerateOptions {
  /** An integer from 0 to 4,294,967,295. The same seed gives the same receipts. */
  readonly seed: number;
  /** How many receipts, 0 to 999,999. */
  readonly count: number;
  /** Upper-case letters and digits. Receipt numbers are `<prefix>-<6 digits>`; give each call its own prefix. */
  readonly prefix: string;
  /** The first receipt date, `YYYY-MM-DD`. */
  readonly from: string;
  /** Receipt dates fall in `from` and the `days - 1` days after it. At least 1. */
  readonly days: number;
}

/**
 * A synthetic receipt's fields: every synthetic receipt prints a receipt number and a tax number, so both keys, which
 * `ReceiptFields` makes optional (AD-23 rule 11), are present here.
 */
export type SyntheticFields = ReceiptFields & {
  readonly receiptNumber: string;
  readonly merchant: ReceiptFields["merchant"] & { readonly taxNumber: string };
};

/** One synthetic receipt: its fields, its image and its id, and its right answers as the `sim` schema stores them. */
export interface SyntheticReceipt {
  readonly fields: SyntheticFields;
  readonly image: Uint8Array;
  /** The SHA-256 of `image`, as lower-case hex. */
  readonly imageId: ImageId;
  readonly row: RightAnswerRow;
}

/** The right probabilities of the scoring model's three checks, and the ones a wrong answer gives. */
const PROBABILITIES = {
  legible: { right: 0.97, wrong: 0.3 },
  amount: { right: 0.96, wrong: 0.4 },
  date: { right: 0.95, wrong: 0.4 },
} as const;

/** The confidence a right decision states. Recorded, never routed on. */
const CONFIDENCE = 0.9;

/** How far a wrong extraction's amount is off, in minor units. */
const WRONG_AMOUNT_OFFSET = 1_000;

const PREFIX = /^[A-Z0-9]+$/;
const MAX_COUNT = 999_999;
/** The largest seed: the generator's state is 32 bits, so a larger or negative seed would repeat another. */
const MAX_SEED = 4_294_967_295;
const DAY_MILLIS = 86_400_000;

/** A seeded 32-bit generator (mulberry32). Integer arithmetic only. */
const prng = (seed: number) => {
  let state = seed;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };
  /** An integer in `[0, bound)`. */
  const below = (bound: number): number => next() % bound;
  return { below };
};

const pick = <A>(items: ReadonlyArray<A>, index: number): A => {
  const item = items[index];
  if (item === undefined) throw new RangeError("index out of range");
  return item;
};

const weightedProfile = (profiles: ReadonlyArray<MerchantProfile>, draw: number): MerchantProfile => {
  let rest = draw;
  for (const profile of profiles) {
    if (rest < profile.weight) return profile;
    rest -= profile.weight;
  }
  return pick(profiles, profiles.length - 1);
};

/** `from` plus `offset` days, by UTC calendar arithmetic. */
const addDays = (from: string, offset: number): string => {
  const [year = 0, month = 1, day = 1] = from.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day) + offset * DAY_MILLIS).toISOString().slice(0, 10);
};

const sha256 = (bytes: Uint8Array): ImageId => ImageId.make(createHash("sha256").update(bytes).digest("hex"));

const clauseOf = (policy: Policy, merchantClass: string) => {
  const id = Object.hasOwn(policy.classes, merchantClass) ? policy.classes[merchantClass] : undefined;
  const clause = policy.clauses.find((c) => c.id === id);
  if (clause === undefined) throw new RangeError(`the simulation's policy maps no clause to ${merchantClass}`);
  return clause;
};

/** The decision for these fields: it cites the clause and repeats the amount, so the reason check passes. */
const decisionFor = (policy: Policy, fields: ReceiptFields, outcome: DecisionProposal["outcome"]): DecisionProposal => {
  const clause = clauseOf(policy, fields.merchant.merchantClass);
  const amount = amountText(fields.amount);
  const reason =
    outcome === "accept"
      ? `Clause ${clause.id} (${clause.title}) covers this receipt; ${amount} is reimbursable.`
      : `Under clause ${clause.id} (${clause.title}) this receipt is not reimbursable: ${amount} is refused.`;
  return { outcome, reason, confidence: CONFIDENCE, clause: clause.id, amount: { ...fields.amount } };
};

const json = (value: unknown): Schema.Json => value as Schema.Json;

const validate = (options: GenerateOptions): void => {
  if (!Number.isInteger(options.seed) || options.seed < 0 || options.seed > MAX_SEED) {
    throw new RangeError(`seed must be an integer from 0 to ${MAX_SEED}`);
  }
  if (!Number.isInteger(options.count) || options.count < 0 || options.count > MAX_COUNT) {
    throw new RangeError(`count must be an integer from 0 to ${MAX_COUNT}`);
  }
  if (!PREFIX.test(options.prefix)) throw new RangeError("prefix must be upper-case letters and digits");
  if (!Schema.is(ReceiptDate)(options.from)) throw new RangeError("from must be a YYYY-MM-DD date");
  if (!Number.isInteger(options.days) || options.days < 1) throw new RangeError("days must be a positive integer");
};

/**
 * `count` synthetic receipts with their right answers. Deterministic in its options; throws a `RangeError` for
 * options out of range.
 */
export const generateReceipts = (
  options: GenerateOptions,
  profiles: ReadonlyArray<MerchantProfile> = merchantProfiles,
  policy: Policy = simPolicy,
): ReadonlyArray<SyntheticReceipt> => {
  validate(options);
  const random = prng(options.seed);
  const totalWeight = profiles.reduce((sum, profile) => sum + profile.weight, 0);
  if (profiles.length === 0 || totalWeight < 1) throw new RangeError("at least one profile with a weight is needed");

  return Array.from({ length: options.count }, (_, index): SyntheticReceipt => {
    const profile = weightedProfile(profiles, random.below(totalWeight));
    const merchant = pick(profile.merchants, random.below(profile.merchants.length));
    const minorUnits = profile.minMinorUnits + random.below(profile.maxMinorUnits - profile.minMinorUnits + 1);
    const date = addDays(options.from, random.below(options.days));
    const acceptable = random.below(100) < profile.acceptablePercent;
    const wrongCategory = pick(
      rules.categories.filter((category) => category !== profile.category),
      random.below(rules.categories.length - 1),
    );

    const fields: SyntheticFields = {
      receiptNumber: `${options.prefix}-${String(index + 1).padStart(6, "0")}`,
      merchant: { name: merchant.name, taxNumber: merchant.taxNumber, merchantClass: profile.merchantClass },
      date,
      amount: { minorUnits, currency: policy.currency },
    };
    const { kind } = rules.deriveKind({ fields, policy, category: profile.category });
    if (kind === undefined) throw new RangeError(`profile ${profile.subKind} gives a receipt with no kind`);

    const image = renderReceiptImage(fields);
    const imageId = sha256(image);
    const wrongFields: ReceiptFields = {
      ...fields,
      amount: { ...fields.amount, minorUnits: minorUnits + WRONG_AMOUNT_OFFSET },
    };
    const outcome = acceptable ? "accept" : "reject";

    const row: RightAnswerRow = {
      receiptNumber: fields.receiptNumber,
      imageId,
      kind,
      subKind: profile.subKind,
      answers: {
        [stepNames.extract]: { right: json(fields), wrong: json(wrongFields) },
        [stepNames.decide]: {
          right: json(decisionFor(policy, fields, outcome)),
          wrong: json(decisionFor(policy, fields, profile.wrongOutcome ?? (acceptable ? "reject" : "accept"))),
        },
        [decisionKeys.legible]: PROBABILITIES.legible,
        [decisionKeys.amount]: PROBABILITIES.amount,
        [decisionKeys.date]: PROBABILITIES.date,
        [decisionKeys.category]: { right: profile.category, wrong: wrongCategory },
      },
    };
    // Story 108: the mark depends on the receipt number only and draws nothing from `random`.
    const ruling = isUnclear(fields.receiptNumber)
      ? rulingFor(fields.receiptNumber, clauseOf(policy, profile.merchantClass).id)
      : undefined;
    const marked: RightAnswerRow =
      ruling === undefined ? row : { ...row, unclear: { step: stepNames.decide, precedent: ruling } };
    return { fields, image, imageId, row: marked };
  });
};
