import { createHash } from "node:crypto";
import { describe, expect, it } from "@effect/vitest";
import { strict } from "@kernel/domain/decode";
import { DecisionProposal, ExtractionProposal } from "@kernel/receipts/identities";
import { rules } from "@kernel/receipts/rules";
import { generateReceipts, merchantProfiles } from "@kernel/sim/receipts/generate";
import { simPolicy } from "@kernel/sim/receipts/policy";
import { decisionKeys, stepNames } from "@kernel/sim/receipts/steps";
import { RightAnswerRow } from "@kernel/sim/scripted/rightAnswers";
import { Schema } from "effect";
import { afterEach, vi } from "vitest";

const options = { seed: 34, count: 100, prefix: "T1", from: "2026-11-02", days: 10 } as const;
const MAX_IMAGE_BYTES = 3_000_000;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47];

afterEach(() => {
  vi.restoreAllMocks();
});

describe("generateReceipts is deterministic (INV-15)", () => {
  it("gives identical bytes and rows for the same options, calling neither Math.random nor Date.now", () => {
    const random = vi.spyOn(Math, "random");
    const now = vi.spyOn(Date, "now");
    const first = generateReceipts(options);
    const second = generateReceipts(options);
    expect(random).not.toHaveBeenCalled();
    expect(now).not.toHaveBeenCalled();
    expect(second).toEqual(first);
    expect(second.map((receipt) => Buffer.from(receipt.image).toString("hex"))).toEqual(
      first.map((receipt) => Buffer.from(receipt.image).toString("hex")),
    );
  });

  it("gives other receipts for another seed", () => {
    const other = generateReceipts({ ...options, seed: 35 });
    const first = generateReceipts(options);
    expect(other.map((r) => r.imageId)).not.toEqual(first.map((r) => r.imageId));
  });

  it("refuses options out of range", () => {
    expect(() => generateReceipts({ ...options, seed: 1.5 })).toThrow(RangeError);
    expect(() => generateReceipts({ ...options, seed: -1 })).toThrow(RangeError);
    expect(() => generateReceipts({ ...options, seed: 4_294_967_296 })).toThrow(RangeError);
    expect(generateReceipts({ ...options, count: 1, seed: 0 })).toHaveLength(1);
    expect(generateReceipts({ ...options, count: 1, seed: 4_294_967_295 })).toHaveLength(1);
    expect(() => generateReceipts({ ...options, count: -1 })).toThrow(RangeError);
    expect(() => generateReceipts({ ...options, prefix: "t-1" })).toThrow(RangeError);
    expect(() => generateReceipts({ ...options, from: "2026-02-31" })).toThrow(RangeError);
    expect(() => generateReceipts({ ...options, days: 0 })).toThrow(RangeError);
  });
});

describe("a generated receipt (REQ-155, REQ-343)", () => {
  const receipts = generateReceipts(options);

  it("prints a unique receipt number of the form <prefix>-<6 digits>", () => {
    const numbers = receipts.map((r) => r.fields.receiptNumber);
    expect(new Set(numbers).size).toBe(100);
    for (const number of numbers) expect(number).toMatch(/^T1-\d{6}$/);
    expect(new Set(receipts.map((r) => r.imageId)).size).toBe(100);
  });

  it("is a PNG under 3,000,000 bytes whose image id is the SHA-256 of its bytes", () => {
    for (const receipt of receipts) {
      expect(Array.from(receipt.image.subarray(0, 4))).toEqual(PNG_SIGNATURE);
      expect(receipt.image.length).toBeLessThan(MAX_IMAGE_BYTES);
      expect(receipt.imageId).toBe(createHash("sha256").update(receipt.image).digest("hex"));
      expect(receipt.row.imageId).toBe(receipt.imageId);
    }
  });

  it("dates fall inside the caller's range", () => {
    for (const receipt of receipts) {
      expect(receipt.fields.date >= "2026-11-02" && receipt.fields.date <= "2026-11-11").toBe(true);
    }
  });

  it("decodes as RightAnswerRow and stores the fields as its right extraction", () => {
    for (const { fields, row } of receipts) {
      expect(Schema.decodeUnknownSync(RightAnswerRow)(row)).toEqual(row);
      const extracted = Schema.decodeUnknownSync(ExtractionProposal, strict)(row.answers[stepNames.extract]?.right);
      expect(extracted).toEqual(fields);
      expect(row.receiptNumber).toBe(fields.receiptNumber);
    }
  });

  it("has the kind rules.deriveKind gives under the simulation's policy", () => {
    for (const { fields, row } of receipts) {
      const category = row.answers[decisionKeys.category]?.right;
      expect(typeof category).toBe("string");
      const { kind } = rules.deriveKind({ fields, policy: simPolicy, category: category as string });
      expect(kind).toBeDefined();
      expect(row.kind).toBe(kind);
    }
  });

  it("has a right decision that cites a policy clause, repeats the amount and passes the reason check", () => {
    for (const { fields, row } of receipts) {
      const proposal = Schema.decodeUnknownSync(DecisionProposal, strict)(row.answers[stepNames.decide]?.right);
      const check = rules.reasonCheck({ fields, policy: simPolicy, proposal });
      expect(check.passed).toBe(true);
      expect(proposal.clause).toBe(simPolicy.classes[fields.merchant.merchantClass]);
    }
  });

  it("has both outcomes among its right decisions", () => {
    const outcomes = new Set(
      receipts.map((r) => Schema.decodeUnknownSync(DecisionProposal)(r.row.answers[stepNames.decide]?.right).outcome),
    );
    expect(outcomes).toEqual(new Set(["accept", "reject"]));
  });

  it("passes the scoring model's checks on its right answers", () => {
    for (const { row } of receipts) {
      expect(row.answers[decisionKeys.legible]?.right).toBeGreaterThanOrEqual(0.8);
      expect(row.answers[decisionKeys.amount]?.right).toBeGreaterThanOrEqual(0.9);
      expect(row.answers[decisionKeys.date]?.right).toBeGreaterThanOrEqual(0.9);
    }
  });
});

describe("the merchant profiles", () => {
  it("use categories from the pack's list, classes the policy maps, and sub-kinds an error profile can name", () => {
    for (const profile of merchantProfiles) {
      expect(rules.categories as ReadonlyArray<string>).toContain(profile.category);
      expect(Object.hasOwn(simPolicy.classes, profile.merchantClass)).toBe(true);
      expect(profile.subKind).toMatch(/^[^/@+\s]+$/);
    }
    expect(new Set(merchantProfiles.map((p) => p.subKind)).size).toBe(merchantProfiles.length);
  });
});
