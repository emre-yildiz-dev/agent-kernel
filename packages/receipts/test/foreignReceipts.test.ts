/**
 * A receipt from another country (story 104, REQ-605 to REQ-608, AD-23 rule 11): the receipt number and the
 * merchant's tax number are optional keys, left out when the receipt prints none, never empty; a receipt with no tax
 * number has no seen key, so `unseen-merchant` fires; the merchant's name is never a key; the currency rule is
 * unchanged. Every check reads the pack value, as the kernel does.
 */
import { describe, expect, it } from "@effect/vitest";
import { strict } from "@kernel/domain/decode";
import { PolicyVersionId } from "@kernel/domain/ids";
import { Schema } from "effect";
import { fixturePolicy as policy, bundleValues as values } from "../src/defaults.js";
import type { ReceiptFields } from "../src/fields.js";
import { receiptPack } from "../src/pack.js";

const decodeFields = Schema.decodeUnknownExit(receiptPack.schemas.extraction.proposal, strict);
const decodes = (input: unknown) => decodeFields(input)._tag === "Success";

/** A receipt that prints both numbers, in lira. */
const full = {
  receiptNumber: "0042",
  merchant: { name: "Lokanta", taxNumber: "1234567890", merchantClass: "restaurant" },
  date: "2026-12-11",
  amount: { minorUnits: 185_000, currency: "TRY" },
} as const;

/** The same receipt without a tax number, and without a receipt number. */
const withoutTaxNumber: ReceiptFields = {
  receiptNumber: full.receiptNumber,
  merchant: { name: full.merchant.name, merchantClass: full.merchant.merchantClass },
  date: full.date,
  amount: full.amount,
};
const withoutEither: ReceiptFields = {
  merchant: { name: full.merchant.name, merchantClass: full.merchant.merchantClass },
  date: full.date,
  amount: full.amount,
};

describe("the receipt number and the tax number are optional keys (REQ-605)", () => {
  it("decodes fields with either key absent, or both", () => {
    expect(decodes(full)).toBe(true);
    expect(decodes(withoutTaxNumber)).toBe(true);
    expect(decodes({ ...full, merchant: withoutTaxNumber.merchant, receiptNumber: undefined })).toBe(false);
    const { receiptNumber: _, ...noReceiptNumber } = full;
    expect(decodes(noReceiptNumber)).toBe(true);
    expect(decodes(withoutEither)).toBe(true);
  });

  it("leaves an absent key out of the decoded fields: absent, not undefined", () => {
    const decoded = decodeFields(withoutEither);
    expect(decoded._tag).toBe("Success");
    if (decoded._tag !== "Success") return;
    expect(Object.hasOwn(decoded.value, "receiptNumber")).toBe(false);
    expect(Object.hasOwn(decoded.value.merchant, "taxNumber")).toBe(false);
  });

  it("refuses fields without the merchant's name, its class, the date or the amount", () => {
    const { name: _n, ...noName } = full.merchant;
    const { merchantClass: _c, ...noClass } = full.merchant;
    const { date: _d, ...noDate } = full;
    const { amount: _a, ...noAmount } = full;
    expect(decodes({ ...full, merchant: noName })).toBe(false);
    expect(decodes({ ...full, merchant: noClass })).toBe(false);
    expect(decodes(noDate)).toBe(false);
    expect(decodes(noAmount)).toBe(false);
    expect(decodes({ ...full, amount: { minorUnits: 185_000 } })).toBe(false);
  });
});

describe("an absent number is left out, never empty (REQ-606)", () => {
  it("refuses an empty string in either key", () => {
    expect(decodes({ ...full, receiptNumber: "" })).toBe(false);
    expect(decodes({ ...full, merchant: { ...full.merchant, taxNumber: "" } })).toBe(false);
  });

  it("refuses null in the decoded Schema: only the provider's codec reads null as absent", () => {
    expect(decodes({ ...full, receiptNumber: null })).toBe(false);
    expect(decodes({ ...full, merchant: { ...full.merchant, taxNumber: null } })).toBe(false);
  });

  it("renders the decider's fields without the absent keys", () => {
    const rendered = receiptPack.renderDecision(
      {
        fields: withoutEither,
        policyVersionId: PolicyVersionId.make("01937a00-0000-7000-8000-0000000000b4"),
        policy,
        precedents: [],
        budgetLimit: 50_000,
      },
      { level: "teacher", instructions: "Decide.", examples: [] },
    );
    const text = JSON.stringify(rendered);
    expect(text).not.toContain("receiptNumber");
    expect(text).not.toContain("taxNumber");
  });
});

describe("no tax number, an unseen merchant (REQ-607)", () => {
  it("gives a TRY receipt without a tax number no seen key, and unseen-merchant fires", () => {
    expect(receiptPack.seenKey(withoutTaxNumber)).toBeUndefined();
    expect(receiptPack.seenKey(withoutEither)).toBeUndefined();
    // The kernel's level step treats an undefined seen key as unseen: `seen` is false.
    const triggers = receiptPack.fireTriggers({
      fields: withoutTaxNumber,
      values,
      policy,
      seen: false,
      policyNewer: false,
    });
    expect(triggers).toContain("unseen-merchant");
  });

  it("keeps the tax number as the seen key when the receipt prints one", () => {
    expect(receiptPack.seenKey(full)).toBe("1234567890");
  });

  it("leaves the currency rule unchanged: another currency without a tax number fires other-currency alone", () => {
    const foreign: ReceiptFields = { ...withoutEither, amount: { minorUnits: 4_550_000, currency: "IDR" } };
    expect(receiptPack.fireTriggers({ fields: foreign, values, policy, seen: false, policyNewer: false })).toEqual([
      "other-currency",
    ]);
    expect(receiptPack.deriveKind({ fields: foreign, policy, category: "meal" }).kind).toBeUndefined();
  });
});

describe("the merchant's name is never a key (REQ-608)", () => {
  it("gives two receipts of the same name and no tax number no seen key", () => {
    const first: ReceiptFields = { ...withoutEither, date: "2026-12-10" };
    const second: ReceiptFields = { ...withoutEither, receiptNumber: "0043" };
    expect(receiptPack.seenKey(first)).toBeUndefined();
    expect(receiptPack.seenKey(second)).toBeUndefined();
  });
});
