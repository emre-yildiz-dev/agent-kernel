/**
 * The receipt pack's rules (story 11): the field check, the reason check, the kind function and the fixed triggers,
 * with the currency rule of architecture 1.5.4. The rules are read through `rules`, the file the pack spreads.
 */
import { describe, expect, it } from "@effect/vitest";
import { fixturePolicy as policy, bundleValues as values } from "../src/defaults.js";
import type { ReceiptFields } from "../src/fields.js";
import type { Policy } from "../src/policy.js";
import { amountStatement, amountText, dateStatement, rules } from "../src/rules.js";

const receipt = (minorUnits: number, currency = "TRY", merchantClass = "restaurant"): ReceiptFields => ({
  receiptNumber: "0042",
  merchant: { name: "Lokanta", taxNumber: "1234567890", merchantClass },
  date: "2026-12-11",
  amount: { minorUnits, currency },
});

const scores = (amount: number, date: number) => [
  { field: "amount", probability: amount },
  { field: "date", probability: date },
];

describe("the field check (REQ-076)", () => {
  it("passes at 0.90 and 0.90 and fails at 0.90 and 0.89", () => {
    expect(rules.fieldCheck({ scores: scores(0.9, 0.9), values })).toEqual({ threshold: 0.9, passed: true });
    expect(rules.fieldCheck({ scores: scores(0.9, 0.89), values })).toEqual({ threshold: 0.9, passed: false });
    expect(rules.fieldCheck({ scores: scores(0.89, 0.9), values }).passed).toBe(false);
  });

  it("fails when the amount or the date has no score", () => {
    expect(rules.fieldCheck({ scores: [{ field: "amount", probability: 1 }], values }).passed).toBe(false);
    expect(rules.fieldCheck({ scores: [{ field: "date", probability: 1 }], values }).passed).toBe(false);
    expect(rules.fieldCheck({ scores: [], values }).passed).toBe(false);
  });
});

describe("the amount is scored with its currency (REQ-448)", () => {
  it("asks about the amount with its currency, and the date, each with the pack's statement", () => {
    expect(rules.scoredValues(receipt(185_000))).toEqual([
      { field: "amount", text: "1850.00 TRY", statement: amountStatement({ minorUnits: 185_000, currency: "TRY" }) },
      { field: "date", text: "2026-12-11", statement: dateStatement("2026-12-11") },
    ]);
  });

  it("renders minor units by the currency's decimals, without floating point", () => {
    expect(amountText({ minorUnits: 5, currency: "TRY" })).toBe("0.05 TRY");
    expect(amountText({ minorUnits: 0, currency: "EUR" })).toBe("0.00 EUR");
    expect(amountText({ minorUnits: 1850, currency: "JPY" })).toBe("1850 JPY");
    expect(amountText({ minorUnits: 1850, currency: "KRW" })).toBe("1850 KRW");
    expect(amountText({ minorUnits: 1_850_125, currency: "IQD" })).toBe("1850.125 IQD");
    expect(amountText({ minorUnits: 185_000, currency: "IDR" })).toBe("1850.00 IDR");
    expect(amountText({ minorUnits: 185_000, currency: "HUF" })).toBe("1850.00 HUF");
    expect(amountText({ minorUnits: 1_850_125, currency: "BHD" })).toBe("1850.125 BHD");
  });

  it("fails the field check when the image shows 1,850 EUR and the fields say 1,850 TRY", () => {
    // A scoring model that confirms only text the image shows: the image shows 1,850.00 EUR.
    const shown = new Set(["1850.00 EUR", "2026-12-11"]);
    const misread = receipt(185_000, "TRY");
    const asked = rules.scoredValues(misread);
    expect(asked[0].text).toContain("TRY");
    expect(asked[0].statement).toContain("TRY (Turkish Lira)");
    const scored = asked.map(({ field, text }) => ({ field, probability: shown.has(text) ? 0.97 : 0.04 }));
    expect(rules.fieldCheck({ scores: scored, values }).passed).toBe(false);
    const read = rules.scoredValues(receipt(185_000, "EUR"));
    const right = read.map(({ field, text }) => ({ field, probability: shown.has(text) ? 0.97 : 0.04 }));
    expect(rules.fieldCheck({ scores: right, values }).passed).toBe(true);
  });
});

describe("the reason check (REQ-077)", () => {
  const right = {
    outcome: "accept",
    reason: "A business meal.",
    confidence: 0.9,
    clause: "4.2",
    amount: { minorUnits: 185_000, currency: "TRY" },
  } as const;

  it("passes a reason that cites an existing clause and the verified amount", () => {
    const result = rules.reasonCheck({
      fields: receipt(185_000),
      policy,
      proposal: { ...right, clause: "4.2", amount: { minorUnits: 185_000, currency: "TRY" } },
    });
    expect(result).toEqual({
      checks: [
        { check: "clause-exists", passed: true },
        { check: "amount-matches", passed: true },
      ],
      passed: true,
    });
  });

  it("fails an unknown clause and an amount off by one minor unit", () => {
    const unknown = rules.reasonCheck({
      fields: receipt(185_000),
      policy,
      proposal: { ...right, clause: "9.9", amount: { minorUnits: 185_000, currency: "TRY" } },
    });
    expect(unknown.passed).toBe(false);
    expect(unknown.checks).toContainEqual({ check: "clause-exists", passed: false });
    const offByOne = rules.reasonCheck({
      fields: receipt(185_000),
      policy,
      proposal: { ...right, clause: "4.2", amount: { minorUnits: 185_001, currency: "TRY" } },
    });
    expect(offByOne.passed).toBe(false);
    expect(offByOne.checks).toContainEqual({ check: "amount-matches", passed: false });
  });

  it("names only the pack's checks", () => {
    const { checks } = rules.reasonCheck({ fields: receipt(1), policy, proposal: right });
    expect(checks.map((c) => c.check)).toEqual([...rules.checks]);
  });
});

describe("the kind (REQ-078, REQ-079, REQ-159)", () => {
  it("derives band, clause and category at a band edge", () => {
    expect(rules.deriveKind({ fields: receipt(100_000), policy, category: "meal" })).toEqual({
      kind: "up-to-1000/4.2/meal",
      basis: {
        band: "rule on the verified amount",
        clause: "rule on the merchant's registered class",
        category: "scoring model",
      },
    });
    expect(rules.deriveKind({ fields: receipt(100_001), policy, category: "meal" }).kind).toBe("1000-to-5000/4.2/meal");
    expect(rules.deriveKind({ fields: receipt(500_000), policy, category: "meal" }).kind).toBe("1000-to-5000/4.2/meal");
    expect(rules.deriveKind({ fields: receipt(500_001), policy, category: "meal" }).kind).toBe("over-5000/4.2/meal");
  });

  it("derives the clause a policy with three classes maps", () => {
    const three: Policy = {
      currency: "TRY",
      clauses: [
        { id: "1", title: "Travel", text: "Travel." },
        { id: "2", title: "Food", text: "Food." },
        { id: "3", title: "Other", text: "Other." },
      ],
      classes: { taxi: "1", restaurant: "2", stationery: "3" },
      bands: [{ id: "all", label: "Any amount" }],
    };
    const kindOf = (merchantClass: string) =>
      rules.deriveKind({ fields: receipt(1_000, "TRY", merchantClass), policy: three, category: "taxi" }).kind;
    expect([kindOf("taxi"), kindOf("restaurant"), kindOf("stationery")]).toEqual([
      "all/1/taxi",
      "all/2/taxi",
      "all/3/taxi",
    ]);
  });

  it("gives no kind when the merchant's class is missing from the policy", () => {
    const result = rules.deriveKind({ fields: receipt(1_000, "TRY", "casino"), policy, category: "meal" });
    expect(result.kind).toBeUndefined();
    expect(result.basis.clause).toBe("no clause for merchant class casino");
  });

  it("gives no kind for a label outside the category list", () => {
    expect(rules.deriveKind({ fields: receipt(1_000), policy, category: "casino" }).kind).toBeUndefined();
    expect(rules.categories).toContain("other");
    expect(rules.categories).toContain("public-transport");
  });
});

describe("the fixed triggers (REQ-072)", () => {
  const base = { values, policy, seen: true, policyNewer: false };

  it("fires and names each trigger, and none when none applies", () => {
    expect(rules.fireTriggers({ ...base, fields: receipt(500_001) })).toEqual(["over-limit"]);
    expect(rules.fireTriggers({ ...base, fields: receipt(500_000) })).toEqual([]);
    expect(rules.fireTriggers({ ...base, fields: receipt(1_000), seen: false })).toEqual(["unseen-merchant"]);
    expect(rules.fireTriggers({ ...base, fields: receipt(1_000), policyNewer: true })).toEqual(["policy-newer"]);
    expect(rules.fireTriggers({ ...base, fields: receipt(1_000) })).toEqual([]);
  });

  it("names only the pack's triggers", () => {
    const all = rules.fireTriggers({ ...base, fields: receipt(900_000), seen: false, policyNewer: true });
    expect(all).toEqual(["over-limit", "unseen-merchant", "policy-newer"]);
    expect(rules.triggers).toEqual([
      "over-limit",
      "unseen-merchant",
      "policy-newer",
      "other-currency",
      "limit-not-comparable",
    ]);
  });

  it("asks about the merchant's tax number", () => {
    expect(rules.seenKey(receipt(1_000))).toBe("1234567890");
  });
});

describe("the currency rule (REQ-445, REQ-446, REQ-447)", () => {
  const base = { values, policy, seen: true, policyNewer: false };

  it("gives a receipt of 1,850 EUR under a TRY policy no kind and no band", () => {
    const result = rules.deriveKind({ fields: receipt(185_000, "EUR"), policy, category: "meal" });
    expect(result).toEqual({ basis: { currency: "EUR, not the policy's TRY" } });
  });

  it("names the currency trigger alone for 9,000 EUR under a 5,000 TRY limit", () => {
    expect(rules.fireTriggers({ ...base, fields: receipt(900_000, "EUR") })).toEqual(["other-currency"]);
    expect(rules.fireTriggers({ ...base, fields: receipt(900_000, "EUR"), seen: false, policyNewer: true })).toEqual([
      "other-currency",
    ]);
  });

  it("compares no amount across currencies", () => {
    // The same count of minor units in another currency never takes a band, never meets the limit and never matches.
    for (const currency of ["EUR", "USD", "JPY"]) {
      expect(rules.deriveKind({ fields: receipt(1_000, currency), policy, category: "meal" }).kind).toBeUndefined();
      expect(rules.fireTriggers({ ...base, fields: receipt(1_000, currency) })).toEqual(["other-currency"]);
      const proposal = {
        outcome: "accept" as const,
        reason: "Meal.",
        confidence: 0.9,
        clause: "4.2",
        amount: { minorUnits: 1_000, currency },
      };
      expect(rules.reasonCheck({ fields: receipt(1_000), policy, proposal }).checks).toContainEqual({
        check: "amount-matches",
        passed: false,
      });
    }
  });

  it("names the limit not comparable, never over the limit, when the limit's currency differs (REQ-472)", () => {
    const euroLimit = { ...values, amountLimit: { minorUnits: 500_000, currency: "EUR" } };
    expect(rules.fireTriggers({ ...base, values: euroLimit, fields: receipt(1_000) })).toEqual([
      "limit-not-comparable",
    ]);
    expect(rules.fireTriggers({ ...base, values: euroLimit, fields: receipt(9_000_000) })).toEqual([
      "limit-not-comparable",
    ]);
    // After a policy version changed the currency, the kernel says the policy is newer: both fire.
    expect(rules.fireTriggers({ ...base, values: euroLimit, fields: receipt(1_000), policyNewer: true })).toEqual([
      "policy-newer",
      "limit-not-comparable",
    ]);
    // A comparable limit never names it.
    expect(rules.fireTriggers({ ...base, fields: receipt(900_000) })).toEqual(["over-limit"]);
  });
});
