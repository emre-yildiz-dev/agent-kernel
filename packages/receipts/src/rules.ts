/**
 * The receipt pack's rules (story 11, AD-23): the field check, the reason check, the kind function with its category
 * list and the fixed triggers. Every function is pure. `pack.ts` spreads `rules`.
 *
 * The currency rule (architecture 1.5.4): a receipt in a currency other than the policy's has no kind, and the
 * currency trigger fires alone, so the teacher decides it. No amount is ever converted, and an amount is compared only
 * with an amount in the same currency.
 */
import type { CheckResult, FieldScore, ScoredValue } from "@kernel/domain/pack";
import { Kind } from "@kernel/domain/vocabulary";
import type { Amount } from "./amount.js";
import type { BundleValues } from "./bundle.js";
import type { ReceiptFields } from "./fields.js";
import type { DecisionProposal } from "./identities.js";
import type { Band, Policy } from "./policy.js";

/** The fixed trigger names, in the order `fireTriggers` names them. */
const triggers = ["over-limit", "unseen-merchant", "policy-newer", "other-currency", "limit-not-comparable"] as const;

/** The reason check's named checks. */
const checks = ["clause-exists", "amount-matches"] as const;

/** The closed list of labels the scoring model picks a receipt's category from. `other` keeps a forced wrong label out. */
const categories = [
  "taxi",
  "public-transport",
  "meal",
  "hotel",
  "fuel",
  "parking",
  "stationery",
  "gift",
  "other",
] as const;

/** The fields the field check needs a score for. */
const scored = ["amount", "date"] as const;

/** ISO 4217 currencies whose minor unit is not a hundredth: a fixed table, so the same fields always give the same words. */
const MINOR_UNIT_EXPONENTS: Readonly<Record<string, number>> = {
  ...Object.fromEntries(
    [
      "BIF",
      "CLP",
      "DJF",
      "GNF",
      "ISK",
      "JPY",
      "KMF",
      "KRW",
      "PYG",
      "RWF",
      "UGX",
      "UYI",
      "VND",
      "VUV",
      "XAF",
      "XOF",
      "XPF",
    ].map((code) => [code, 0]),
  ),
  ...Object.fromEntries(["BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND"].map((code) => [code, 3])),
  CLF: 4,
  UYW: 4,
};

/** The number of decimals of a currency's minor unit, by ISO 4217: 2 unless the table says otherwise. */
const decimalsOf = (currency: string): number => MINOR_UNIT_EXPONENTS[currency] ?? 2;

/** The integer and fraction digits of an amount, by its currency's decimals. Integer and string work only. */
const amountParts = (amount: Amount): { readonly whole: string; readonly fraction: string } => {
  const decimals = decimalsOf(amount.currency);
  if (decimals === 0) return { whole: String(amount.minorUnits), fraction: "" };
  const digits = String(amount.minorUnits).padStart(decimals + 1, "0");
  return { whole: digits.slice(0, -decimals), fraction: digits.slice(-decimals) };
};

/**
 * An amount's normalised text, with its currency: 185000 TRY minor units is `1850.00 TRY`. A point before the
 * decimals, no grouping. The simulation prints it on its synthetic receipts.
 */
export const amountText = (amount: Amount): string => {
  const { whole, fraction } = amountParts(amount);
  return fraction === "" ? `${whole} ${amount.currency}` : `${whole}.${fraction} ${amount.currency}`;
};

/** The English month names, January first: a fixed table, so no locale data is read. */
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

/** English names of common ISO 4217 currencies: a fixed table. A code not in it is named by its code alone. */
const CURRENCY_NAMES: Readonly<Record<string, string>> = {
  AED: "UAE Dirham",
  AUD: "Australian Dollar",
  AZN: "Azerbaijani Manat",
  BGN: "Bulgarian Lev",
  BHD: "Bahraini Dinar",
  BRL: "Brazilian Real",
  CAD: "Canadian Dollar",
  CHF: "Swiss Franc",
  CNY: "Chinese Yuan",
  CZK: "Czech Koruna",
  DKK: "Danish Krone",
  EGP: "Egyptian Pound",
  EUR: "Euro",
  GBP: "Pound Sterling",
  GEL: "Georgian Lari",
  HKD: "Hong Kong Dollar",
  HUF: "Hungarian Forint",
  IDR: "Indonesian Rupiah",
  ILS: "Israeli New Shekel",
  INR: "Indian Rupee",
  IQD: "Iraqi Dinar",
  JOD: "Jordanian Dinar",
  JPY: "Japanese Yen",
  KRW: "South Korean Won",
  KWD: "Kuwaiti Dinar",
  KZT: "Kazakhstani Tenge",
  MXN: "Mexican Peso",
  NOK: "Norwegian Krone",
  NZD: "New Zealand Dollar",
  OMR: "Omani Rial",
  PLN: "Polish Zloty",
  QAR: "Qatari Riyal",
  RON: "Romanian Leu",
  RSD: "Serbian Dinar",
  RUB: "Russian Ruble",
  SAR: "Saudi Riyal",
  SEK: "Swedish Krona",
  SGD: "Singapore Dollar",
  THB: "Thai Baht",
  TND: "Tunisian Dinar",
  TRY: "Turkish Lira",
  UAH: "Ukrainian Hryvnia",
  USD: "US Dollar",
  ZAR: "South African Rand",
};

/** The name of each fraction of a whole unit, by the number of decimals. */
const FRACTION_NAMES: Readonly<Record<number, string>> = {
  1: "tenths",
  2: "hundredths",
  3: "thousandths",
  4: "ten-thousandths",
};

/** The whole part with its thousands grouped by `mark`: `2474` by `.` is `2.474`. String slicing only. */
const grouped = (whole: string, mark: string): string => {
  const groups: Array<string> = [];
  for (let end = whole.length; end > 0; end -= 3) groups.unshift(whole.slice(Math.max(0, end - 3), end));
  return groups.join(mark);
};

/**
 * The date's statement (AD-23 rule 10): the date with its month by name and its normalised form, and both orders a
 * receipt prints, day first and month first, computed from the digits. A pure function: no `Date`, no `Intl`.
 */
export const dateStatement = (date: string): string => {
  const [year = "", month = "", day = ""] = date.split("-");
  const monthName = MONTHS[Number(month) - 1] ?? month;
  return (
    `The date printed on this receipt is ${Number(day)} ${monthName} ${year} (${date}). ` +
    "Receipts print dates in the order usual in their country: " +
    `day first in Türkiye and most of Europe (${day}.${month}.${year}), ` +
    `month first in the United States (${month}/${day}/${year}).`
  );
};

/**
 * The amount's statement (AD-23 rule 10): the total to pay with its currency code and name, its whole units and
 * fraction, the printed forms with either decimal mark (thousands grouped by the other), any currency mark or none,
 * and the currency rule. A currency without decimals gets the grouped forms only. Integer and string work only.
 */
export const amountStatement = (amount: Amount): string => {
  const { whole, fraction } = amountParts(amount);
  const name = CURRENCY_NAMES[amount.currency];
  const value = `${amountText(amount)}${name === undefined ? "" : ` (${name})`}`;
  const units =
    fraction === ""
      ? `${whole} whole units, with no decimals`
      : `${whole} whole units and ${Number(fraction)} ${FRACTION_NAMES[fraction.length] ?? "parts"}`;
  const forms =
    fraction === ""
      ? whole.length <= 3
        ? `It may be printed as ${whole}`
        : `It may be printed with its thousands grouped by a comma or a point (${grouped(whole, ",")} or ${grouped(whole, ".")})`
      : "It may be printed with a decimal comma or a decimal point " +
        `(${grouped(whole, ".")},${fraction} or ${grouped(whole, ",")}.${fraction})`;
  return (
    `The total to pay printed on this receipt is ${value}: ${units}. ` +
    `${forms}, with a currency sign, name or code, or none. ` +
    "A receipt that prints no currency counts as the currency of the country it was issued in. " +
    "A receipt that prints another currency does not confirm this amount."
  );
};

/** The band of an amount in the policy's currency: the first whose inclusive bound holds it, or the last. */
const bandOf = (policy: Policy, minorUnits: number): Band | undefined =>
  policy.bands.find((band) => band.upTo === undefined || minorUnits <= band.upTo);

const sameAmount = (a: Amount, b: Amount): boolean => a.currency === b.currency && a.minorUnits === b.minorUnits;

export const rules = {
  triggers,
  checks,
  categories,

  /**
   * The amount, scored together with its currency (REQ-448), and the date: each normalised value with the statement
   * the scoring model confirms, in whatever form the receipt prints it (AD-23 rule 10).
   */
  scoredValues: (fields: ReceiptFields): readonly [ScoredValue, ...Array<ScoredValue>] => [
    { field: "amount", text: amountText(fields.amount), statement: amountStatement(fields.amount) },
    { field: "date", text: fields.date, statement: dateStatement(fields.date) },
  ],

  /** The unseen-merchant trigger asks about the merchant's tax number. */
  seenKey: (fields: ReceiptFields): string | undefined => fields.merchant.taxNumber,

  /**
   * The kind: amount band and clause by rule on the verified fields, category from the scoring model's label (REQ-078,
   * REQ-159). No kind for a receipt in another currency, with no band derived (REQ-445), for a class the policy does
   * not map to a clause (REQ-079), or for a label outside the category list.
   */
  deriveKind: ({
    fields,
    policy,
    category,
  }: {
    readonly fields: ReceiptFields;
    readonly policy: Policy;
    readonly category: string;
  }): { readonly kind?: Kind; readonly basis: Readonly<Record<string, string>> } => {
    if (fields.amount.currency !== policy.currency) {
      return { basis: { currency: `${fields.amount.currency}, not the policy's ${policy.currency}` } };
    }
    const band = bandOf(policy, fields.amount.minorUnits);
    const clause = Object.hasOwn(policy.classes, fields.merchant.merchantClass)
      ? policy.classes[fields.merchant.merchantClass]
      : undefined;
    const known = (categories as ReadonlyArray<string>).includes(category);
    const basis: Record<string, string> = {
      band: band === undefined ? "no band for the verified amount" : "rule on the verified amount",
      clause:
        clause === undefined
          ? `no clause for merchant class ${fields.merchant.merchantClass}`
          : "rule on the merchant's registered class",
      category: known ? "scoring model" : `scoring model label ${category || "(empty)"} is not in the list`,
    };
    if (band === undefined || clause === undefined || !known) return { basis };
    return { kind: Kind.make(`${band.id}/${clause}/${category}`), basis };
  },

  /** Passes only when the amount and the date each have a score and every score reaches the threshold (REQ-076). */
  fieldCheck: ({ scores, values }: { readonly scores: ReadonlyArray<FieldScore>; readonly values: BundleValues }) => {
    const threshold = values.fieldCheckThreshold;
    const passed =
      scored.every((field) => scores.some((score) => score.field === field)) &&
      scores.every((score) => score.probability >= threshold);
    return { threshold, passed };
  },

  /**
   * The cited clause exists in the policy, and the amount the reason states equals the verified amount in the same
   * currency (REQ-077). An amount in another currency never matches: nothing is converted (REQ-447).
   */
  reasonCheck: ({
    fields,
    policy,
    proposal,
  }: {
    readonly fields: ReceiptFields;
    readonly policy: Policy;
    readonly proposal: DecisionProposal;
  }): { readonly checks: ReadonlyArray<CheckResult>; readonly passed: boolean } => {
    const results: ReadonlyArray<CheckResult> = [
      { check: "clause-exists", passed: policy.clauses.some((c) => c.id === proposal.clause) },
      { check: "amount-matches", passed: sameAmount(proposal.amount, fields.amount) },
    ];
    return { checks: results, passed: results.every((result) => result.passed) };
  },

  /**
   * The fixed triggers (REQ-072). A receipt in a currency other than the policy's fires `other-currency` alone: the
   * amount limit is not evaluated (REQ-446). A limit in a currency other than the receipt's (after a policy version
   * changed the currency) is never compared: `limit-not-comparable` fires instead of `over-limit`, beside
   * `policy-newer` when the kernel says the policy is newer, and the teacher decides (REQ-472).
   */
  fireTriggers: ({
    fields,
    values,
    policy,
    seen,
    policyNewer,
  }: {
    readonly fields: ReceiptFields;
    readonly values: BundleValues;
    readonly policy: Policy;
    readonly seen: boolean;
    readonly policyNewer: boolean;
  }): ReadonlyArray<string> => {
    if (fields.amount.currency !== policy.currency) return ["other-currency"];
    const limit = values.amountLimit;
    const comparable = limit.currency === fields.amount.currency;
    const overLimit = comparable && fields.amount.minorUnits > limit.minorUnits;
    return [
      ...(overLimit ? (["over-limit"] as const) : []),
      ...(seen ? [] : (["unseen-merchant"] as const)),
      ...(policyNewer ? (["policy-newer"] as const) : []),
      ...(comparable ? [] : (["limit-not-comparable"] as const)),
    ];
  },
} as const;
