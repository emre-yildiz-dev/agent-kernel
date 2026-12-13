/**
 * The pure rules of `distillation@1` (story 59): the citation check both ways (REQ-220, REQ-556), the merged
 * precedent's content, and whether a replayed outcome changed (REQ-222), conservatively.
 */
import { describe, expect, it } from "@effect/vitest";
import { citationCheck, mergedPrecedentOf, outcomeChanged } from "@kernel/kernel/workflows/distillation/rules";

const A = "01890a5d-ac96-774b-bcce-b302099a8001";
const B = "01890a5d-ac96-774b-bcce-b302099a8002";
const C = "01890a5d-ac96-774b-bcce-b302099a8003";

const entry = (...statements: ReadonlyArray<ReadonlyArray<string>>) => ({
  statements: statements.map((sourceIds, i) => ({ text: `Statement ${i}.`, sourceIds })),
});

describe("citationCheck (REQ-220, REQ-556)", () => {
  it("passes when every statement cites originals and every original is cited", () => {
    expect(citationCheck(entry([A, B, C]), [A, B, C])).toBe(true);
    expect(citationCheck(entry([A], [B, C]), [A, B, C])).toBe(true);
    expect(citationCheck(entry([A, B], [B, C]), [A, B, C])).toBe(true);
  });

  it("fails a statement with no source id", () => {
    expect(citationCheck(entry([A, B, C], []), [A, B, C])).toBe(false);
  });

  it("fails a source that is not an original", () => {
    expect(citationCheck(entry([A, B, C, "01890a5d-ac96-774b-bcce-b302099a8999"]), [A, B, C])).toBe(false);
  });

  it("fails an original left uncited", () => {
    expect(citationCheck(entry([A, B]), [A, B, C])).toBe(false);
  });

  it("fails an entry with no statement", () => {
    expect(citationCheck({ statements: [] }, [A])).toBe(false);
  });
});

describe("mergedPrecedentOf", () => {
  it("joins the distinct clause references in order and the statements' texts by line", () => {
    const merged = mergedPrecedentOf(
      [
        { text: "First.", sourceIds: [A, B] },
        { text: "Second.", sourceIds: [C] },
      ],
      [
        { precedent: { policyRef: "r2", ruling: "x" } },
        { precedent: { policyRef: "r1", ruling: "y" } },
        { precedent: { policyRef: "r2", ruling: "z" } },
      ],
    );
    expect(merged).toEqual({
      policyRef: "r2, r1",
      ruling: "First.\nSecond.",
      statements: [
        { text: "First.", sourceIds: [A, B] },
        { text: "Second.", sourceIds: [C] },
      ],
    });
  });
});

describe("outcomeChanged (REQ-222)", () => {
  const issued = new Map([
    [A, "yes"],
    [B, "no"],
  ]);

  it("no case: nothing changed", () => {
    expect(outcomeChanged([], new Map(), new Map())).toEqual({ cases: 0, changedCases: 0, outcomeChanged: false });
  });

  it("every replay equals its issued outcome: unchanged", () => {
    const replayed = new Map([
      [A, "yes"],
      [B, "no"],
    ]);
    expect(outcomeChanged([A, B], replayed, issued)).toEqual({ cases: 2, changedCases: 0, outcomeChanged: false });
  });

  it("a different outcome changed", () => {
    const replayed = new Map([
      [A, "no"],
      [B, "no"],
    ]);
    expect(outcomeChanged([A, B], replayed, issued)).toEqual({ cases: 2, changedCases: 1, outcomeChanged: true });
  });

  it("a would-pass-up, a missing replay and a job with no issued outcome count as changed", () => {
    const replayed = new Map([
      [A, "would-pass-up"],
      [C, "yes"],
    ]);
    expect(outcomeChanged([A, B, C], replayed, issued)).toEqual({ cases: 3, changedCases: 3, outcomeChanged: true });
  });
});
