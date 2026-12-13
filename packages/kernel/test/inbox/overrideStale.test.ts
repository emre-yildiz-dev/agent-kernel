/**
 * The stale check of a restoring override (story 87): a restore is stale when, after it was proposed, its kind was
 * demoted or un-earned, or the live version changed.
 */
import { restoreIsStale } from "@kernel/kernel/inbox/override";
import { describe, expect, it } from "vitest";

const signed = (position: number, version: string, kinds: ReadonlyArray<string>) => ({
  position,
  workingDay: 1,
  event: { _tag: "PromotionSigned", bundleVersionId: version, kinds },
});
const demoted = (position: number, kind: string) => ({
  position,
  workingDay: 1,
  event: { _tag: "KindDemoted", kind, bundleVersionId: "v1" },
});
const overridden = (position: number, kind: string, earned: boolean) => ({
  position,
  workingDay: 1,
  event: { _tag: "KindOverridden", kind, earned },
});

describe("restoreIsStale (story 87)", () => {
  const history = [signed(1, "v1", ["a", "b"]), demoted(2, "a")];

  it("is fresh when nothing about the kind happened after the proposal", () => {
    expect(restoreIsStale([...history, demoted(5, "b")], 3, "a", 1)).toBe(false);
  });

  it("is stale after a later demotion of the kind", () => {
    expect(restoreIsStale([...history, demoted(5, "a")], 3, "a", 1)).toBe(true);
  });

  it("is stale after a later un-earning override of the kind, not after a restoring one", () => {
    expect(restoreIsStale([...history, overridden(5, "a", false)], 3, "a", 1)).toBe(true);
    expect(restoreIsStale([...history, overridden(5, "a", true)], 3, "a", 1)).toBe(false);
  });

  it("is stale when the live version changed since the proposal", () => {
    expect(restoreIsStale([...history, signed(5, "v2", ["a"])], 3, "a", 1)).toBe(true);
  });

  it("ignores what came before the proposal", () => {
    expect(restoreIsStale(history, 3, "a", 1)).toBe(false);
  });
});
