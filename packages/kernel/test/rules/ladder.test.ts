import { describe, expect, it } from "@effect/vitest";
import type { KindDemoted, KindOverridden, PromotionSigned } from "@kernel/domain/events/ladder";
import { BundleVersionId, PromotionId, ReviewId, UserId } from "@kernel/domain/ids";
import { Kind } from "@kernel/domain/vocabulary";
import type { RecordedEvent } from "@kernel/kernel/rules/judgedPool";
import { isEarned, ladder, overrideEarns } from "@kernel/kernel/rules/ladder";

const id = (n: number) => `0190a5c0-0000-7000-8000-${n.toString().padStart(12, "0")}`;
const v1 = BundleVersionId.make(id(1));
const v2 = BundleVersionId.make(id(2));
const operator = UserId.make(id(900));
const kindA = Kind.make("kind-a");
const kindB = Kind.make("kind-b");

const at = <E extends { readonly _tag: string }>(workingDay: number, event: E): RecordedEvent => ({
  workingDay,
  event,
});
const signed = (day: number, version: BundleVersionId, kinds: ReadonlyArray<Kind>) =>
  at<PromotionSigned>(day, {
    _tag: "PromotionSigned",
    promotionId: PromotionId.make(id(100 + day)),
    bundleVersionId: version,
    kinds,
    reviewId: ReviewId.make(id(200 + day)),
    signer: operator,
  });
const demoted = (day: number, kind: Kind, version: BundleVersionId = v1) =>
  at<KindDemoted>(day, {
    _tag: "KindDemoted",
    kind,
    bundleVersionId: version,
    windowDays: 5,
    countedErrors: 3,
    judged: 60,
  });
const overridden = (day: number, kind: Kind, earned: boolean) =>
  at<KindOverridden>(day, { _tag: "KindOverridden", kind, earned, by: operator, reason: "a reason" });

describe("ladder (REQ-181)", () => {
  it("earns a signed kind until a later demotion takes it away", () => {
    const events = [signed(1, v1, [kindA]), demoted(3, kindA)];
    expect(isEarned(events, { kind: kindA, asOf: 2 })).toBe(true);
    expect(isEarned(events, { kind: kindA, asOf: 3 })).toBe(false);
  });

  it("restores a demoted kind by override, never earns an unsigned one, and un-earns by override", () => {
    const events = [signed(1, v1, [kindA]), demoted(2, kindA), overridden(3, kindA, true), overridden(3, kindB, true)];
    const now = ladder(events, 3);
    expect(now.earned.has(kindA)).toBe(true);
    expect(now.earned.has(kindB)).toBe(false);
    expect(isEarned([...events, overridden(4, kindA, false)], { kind: kindA, asOf: 4 })).toBe(false);
  });

  it("has no live version and nothing earned before any signing", () => {
    const events = [at(1, { _tag: "BundleVersionPublished", bundleVersionId: v1 })];
    const now = ladder(events, 5);
    expect(now).not.toHaveProperty("liveVersion");
    expect(now.signed.size).toBe(0);
    expect(now.earned.size).toBe(0);
    expect(now.earnedAt.size).toBe(0);
  });

  it("un-earns on a demotion that names an older version", () => {
    const events = [signed(1, v1, [kindA]), signed(2, v2, [kindA]), demoted(3, kindA, v1)];
    expect(isEarned(events, { kind: kindA, asOf: 3 })).toBe(false);
  });
});

describe("ladder (REQ-182)", () => {
  it("makes a newly signed version live and un-earns the kinds it did not pass", () => {
    const events = [signed(1, v1, [kindA, kindB]), signed(2, v2, [kindA])];
    const now = ladder(events, 2);
    expect(now.liveVersion).toBe(v2);
    expect([...now.signed]).toStrictEqual([kindA]);
    expect([...now.earned]).toStrictEqual([kindA]);
    expect(ladder(events, 1).liveVersion).toBe(v1);
  });
});

describe("overrideEarns (REQ-465): an override never earns a kind the live promotion did not name", () => {
  it("restores only a kind the live promotion named, and un-earns always", () => {
    const named = new Set([kindA]);
    expect(overrideEarns(named, { kind: kindA, earned: true })).toBe(true);
    expect(overrideEarns(named, { kind: kindB, earned: true })).toBe(false);
    expect(overrideEarns(named, { kind: kindA, earned: false })).toBe(false);
  });

  it("drives the ladder: B never earned by override, A earned again after its demotion", () => {
    const events = [signed(1, v1, [kindA]), overridden(2, kindB, true), demoted(3, kindA), overridden(4, kindA, true)];
    expect(isEarned(events, { kind: kindB, asOf: 4 })).toBe(false);
    expect(isEarned(events, { kind: kindA, asOf: 3 })).toBe(false);
    expect(isEarned(events, { kind: kindA, asOf: 4 })).toBe(true);
  });

  it("does not restore a kind only an earlier version's promotion named", () => {
    const events = [signed(1, v1, [kindA, kindB]), signed(2, v2, [kindA]), overridden(3, kindB, true)];
    expect(isEarned(events, { kind: kindB, asOf: 3 })).toBe(false);
  });
});

describe("ladder earnedAt", () => {
  it("is the record position of the event that last earned each kind", () => {
    const events = [
      signed(1, v1, [kindA, kindB]), // 0
      demoted(2, kindA), // 1
      overridden(3, kindA, true), // 2: not earned to earned
      overridden(3, kindB, true), // 3: already earned, no new grant
      signed(4, v1, [kindB]), // 4: a new grant for B, A un-earned
    ];
    expect([...ladder(events, 3).earnedAt]).toStrictEqual([
      [kindA, 2],
      [kindB, 0],
    ]);
    const later = ladder(events, 4);
    expect(later.earnedAt.get(kindB)).toBe(4);
    expect(later.earnedAt.get(kindA)).toBe(2);
    expect(later.earned.has(kindA)).toBe(false);
  });

  it("has no entry for a kind never earned", () => {
    const events = [signed(1, v1, [kindA]), overridden(2, kindB, true)];
    expect(ladder(events, 2).earnedAt.has(kindB)).toBe(false);
  });
});

describe("ladder as of a working day (INV-15)", () => {
  it("ignores a promotion, demotion or override after asOf", () => {
    const events = [signed(1, v1, [kindA]), demoted(5, kindA), signed(6, v2, [kindB]), overridden(7, kindA, false)];
    const now = ladder(events, 4);
    expect(now.liveVersion).toBe(v1);
    expect([...now.earned]).toStrictEqual([kindA]);
    expect(isEarned([signed(9, v1, [kindA])], { kind: kindA, asOf: 8 })).toBe(false);
  });
});

describe("ladder arguments (INV-14)", () => {
  it("throws a RangeError for asOf or a working day outside the domain", () => {
    const events = [signed(1, v1, [kindA])];
    expect(() => ladder(events, -1)).toThrow(RangeError);
    expect(() => ladder(events, 2.5)).toThrow(RangeError);
    expect(() => ladder([at(1.5, { _tag: "KindDemoted", kind: kindA })], 5)).toThrow(RangeError);
    expect(() => isEarned(events, { kind: kindA, asOf: -1 })).toThrow(RangeError);
  });

  it("throws a RangeError for a malformed ladder event", () => {
    expect(() => ladder([at(1, { _tag: "PromotionSigned", bundleVersionId: v1, kinds: "kind-a" })], 5)).toThrow(
      RangeError,
    );
    expect(() => ladder([at(1, { _tag: "KindDemoted" })], 5)).toThrow(RangeError);
    expect(() => ladder([at(1, { _tag: "KindOverridden", kind: kindA, earned: "yes" })], 5)).toThrow(RangeError);
  });
});
