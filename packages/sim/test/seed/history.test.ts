/**
 * Story 52, REQ-203, REQ-290: the seed's composition is exact; the weak sub-kind is 2% of the drill's kind and every
 * one of its receipts is acceptable; the warm-up holds one receipt per merchant, never the weak sub-kind's.
 */
import { describe, expect, it } from "@effect/vitest";
import { generateReceipts, merchantProfiles } from "@kernel/sim/receipts/generate";
import {
  compositionOf,
  DRILL_KIND,
  defaultShape,
  MAIN_SUB_KIND,
  rightOutcomeOf,
  seedHistory,
  WEAK_SUB_KIND,
} from "@kernel/sim/seed/history";

const FROM = "2026-12-11";

describe("the seed history (REQ-203, REQ-290)", () => {
  const history = seedHistory(defaultShape, 52, "SEED", FROM);

  it("is 700 receipts, 600 of the kind, about 540 acceptable, 12 of the sub-kind, all 12 acceptable", () => {
    const c = compositionOf(history.all);
    expect(c.receipts).toBe(700);
    expect(c.kind).toBe(600);
    expect(c.kindAcceptable).toBeGreaterThanOrEqual(520);
    expect(c.kindAcceptable).toBeLessThanOrEqual(560);
    expect(c.subKind).toBe(12);
    expect(c.subKindAcceptable).toBe(12);
  });

  it("gives every receipt of the kind's count the drill kind, and the others other kinds", () => {
    const ofKind = history.all.filter((r) => [MAIN_SUB_KIND, WEAK_SUB_KIND].includes(r.row.subKind));
    expect(ofKind).toHaveLength(600);
    expect(ofKind.every((r) => r.row.kind === DRILL_KIND)).toBe(true);
    expect(history.all.filter((r) => r.row.kind === DRILL_KIND)).toHaveLength(600);
  });

  it("gives unique receipt numbers, none under the golden set's prefix", () => {
    const numbers = history.all.map((r) => r.fields.receiptNumber);
    expect(new Set(numbers).size).toBe(numbers.length);
    expect(numbers.some((n) => n.startsWith("SEEDG"))).toBe(false);
  });

  it("splits into a warm-up of one receipt per merchant and the bulk, never warming up with the sub-kind", () => {
    expect(history.warmUp.length + history.bulk.length).toBe(history.all.length);
    const merchants = history.warmUp.map((r) => r.fields.merchant.taxNumber);
    expect(new Set(merchants).size).toBe(merchants.length);
    expect(new Set(history.all.map((r) => r.fields.merchant.taxNumber)).size).toBe(merchants.length);
    expect(history.warmUp.some((r) => r.row.subKind === WEAK_SUB_KIND)).toBe(false);
  });

  it("is deterministic", () => {
    const again = seedHistory(defaultShape, 52, "SEED", FROM);
    expect(again.all.map((r) => r.imageId)).toEqual(history.all.map((r) => r.imageId));
  });

  it("makes exactly the asked number of sub-kind receipts reject-deserving", () => {
    const scaled = seedHistory(
      { kindCount: 30, otherCount: 0, kindAcceptablePercent: 100, subKindPercent: 2, wrongAcceptances: 1 },
      7,
      "SCALED",
      FROM,
    );
    const sub = scaled.all.filter((r) => r.row.subKind === WEAK_SUB_KIND);
    expect(sub).toHaveLength(1);
    expect(sub.map((r) => rightOutcomeOf(r.row))).toEqual(["reject"]);
    expect(scaled.all.filter((r) => rightOutcomeOf(r.row) === "reject")).toHaveLength(1);
    expect(scaled.bulk).toContain(sub[0]);
  });

  it("refuses a sub-kind larger than its kind", () => {
    expect(() => seedHistory({ ...defaultShape, kindCount: 1, wrongAcceptances: 2 }, 1, "SEED", FROM)).toThrow(
      RangeError,
    );
  });

  it("leaves the generator's own profiles and draws unchanged", () => {
    expect(merchantProfiles.some((p) => p.subKind === WEAK_SUB_KIND)).toBe(false);
    expect(merchantProfiles.every((p) => p.wrongOutcome === undefined)).toBe(true);
    const receipts = generateReceipts({ seed: 1, count: 50, prefix: "SAME", from: FROM, days: 1 });
    for (const r of receipts) {
      const right = rightOutcomeOf(r.row);
      const wrong = (r.row.answers.decide?.wrong as { readonly outcome?: string } | undefined)?.outcome;
      expect(wrong).toBe(right === "accept" ? "reject" : "accept");
    }
  });
});
