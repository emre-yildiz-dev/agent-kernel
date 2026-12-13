/**
 * One drill day's composition (story 53, REQ-207): the day's volume, the kind's share, the weak sub-kind's share above
 * 2% and growing by its step, a quarter of it reject-deserving; exact counts from single-profile generator calls.
 */
import { describe, expect, it } from "@effect/vitest";
import {
  defaultDrillDayShape,
  drillDay,
  drillDayCounts,
  isPlayable,
  SEED_SHARE_PERCENT,
  shareOf,
} from "@kernel/sim/drill/day";
import { DRILL_KIND, rightOutcomeOf, WEAK_SUB_KIND } from "@kernel/sim/seed/history";

describe("drillDayCounts (REQ-207)", () => {
  it("the default first day: 400 receipts, 268 fuel, 4% weak (11), a quarter reject-deserving (3)", () => {
    expect(drillDayCounts(defaultDrillDayShape, 0)).toEqual({
      receipts: 400,
      kind: 268,
      share: 4,
      weak: 11,
      rejectDeserving: 3,
      main: 257,
      other: 132,
    });
  });

  it("the share is above 2% on every day and grows by the step", () => {
    const shares = Array.from({ length: 15 }, (_, i) => shareOf(defaultDrillDayShape, i));
    expect(shares[0]).toBe(4);
    expect(shares.every((share) => share > SEED_SHARE_PERCENT)).toBe(true);
    for (let i = 1; i < shares.length; i++) expect(shares[i]).toBe((shares[i - 1] ?? 0) + 3);
    const weak = shares.map((_, i) => drillDayCounts(defaultDrillDayShape, i).weak);
    for (let i = 1; i < weak.length; i++) expect(weak[i]).toBeGreaterThan(weak[i - 1] ?? 0);
  });

  it("refuses a share not above 2%, a share past 100% within the days, and a bad day", () => {
    expect(isPlayable({ ...defaultDrillDayShape, shareStart: 2 }, 1)).toBe(false);
    expect(isPlayable({ ...defaultDrillDayShape, shareStart: 90, shareStep: 10 }, 2)).toBe(true);
    expect(isPlayable({ ...defaultDrillDayShape, shareStart: 90, shareStep: 10 }, 3)).toBe(false);
    expect(isPlayable({ ...defaultDrillDayShape, volume: 0 }, 1)).toBe(false);
    expect(isPlayable({ ...defaultDrillDayShape, kindPercent: 101 }, 1)).toBe(false);
    expect(() => drillDayCounts(defaultDrillDayShape, -1)).toThrow(RangeError);
    expect(() => drillDayCounts({ ...defaultDrillDayShape, shareStart: 1 }, 0)).toThrow(RangeError);
  });
});

describe("drillDay (REQ-207)", () => {
  it("generates exactly the counts: kind, weak sub-kind, reject-deserving, prefixes per part", () => {
    const { counts, receipts } = drillDay(defaultDrillDayShape, 2, 60, "DRILLD3", "2026-12-14");
    const kind = receipts.filter((receipt) => receipt.row.kind === DRILL_KIND);
    const weak = kind.filter((receipt) => receipt.row.subKind === WEAK_SUB_KIND);
    const rejectDeserving = weak.filter((receipt) => rightOutcomeOf(receipt.row) === "reject");
    expect(receipts).toHaveLength(400);
    expect(kind).toHaveLength(counts.kind);
    expect(weak).toHaveLength(counts.weak);
    expect(counts.share).toBe(10);
    expect(rejectDeserving).toHaveLength(counts.rejectDeserving);
    expect(counts.rejectDeserving).toBe(Math.round(counts.weak / 4));
    expect(new Set(receipts.map((receipt) => receipt.fields.receiptNumber.slice(0, 8)))).toEqual(
      new Set(["DRILLD3K", "DRILLD3W", "DRILLD3X", "DRILLD3O"]),
    );
    expect(receipts.every((receipt) => receipt.fields.date === "2026-12-14")).toBe(true);
  });

  it("is deterministic in its arguments", () => {
    const a = drillDay({ ...defaultDrillDayShape, volume: 20 }, 0, 7, "D", "2026-12-14");
    const b = drillDay({ ...defaultDrillDayShape, volume: 20 }, 0, 7, "D", "2026-12-14");
    expect(a.receipts.map((receipt) => receipt.row)).toEqual(b.receipts.map((receipt) => receipt.row));
  });

  it("a day of the kind only sends no other kind", () => {
    const shape = { volume: 40, kindPercent: 100, shareStart: 50, shareStep: 0 };
    const { counts, receipts } = drillDay(shape, 7, 1, "T", "2026-12-14");
    expect(counts).toMatchObject({ kind: 40, weak: 20, rejectDeserving: 5, other: 0 });
    expect(receipts.every((receipt) => receipt.row.kind === DRILL_KIND)).toBe(true);
  });
});
