import { describe, expect, it } from "@effect/vitest";
import { type OutcomeSet, outcome } from "@kernel/kernel/rules/outcome";
import { stubPack } from "@kernel/test-utils/stubPack";

// A neutral two-outcome set, local to this test: the counted error is "up" issued, "down" judged.
const twoOutcomes = {
  outcomes: ["up", "down"],
  countedError: { issued: "up", judged: "down" },
} as const satisfies OutcomeSet<"up" | "down">;

describe("outcome (REQ-171)", () => {
  it("returns agree for equal values and a reversal otherwise, counted only for the counted error", () => {
    expect(outcome(twoOutcomes, "up", "up")).toStrictEqual({ _tag: "Agree", outcome: "up" });
    expect(outcome(twoOutcomes, "down", "down")).toStrictEqual({ _tag: "Agree", outcome: "down" });
    expect(outcome(twoOutcomes, "up", "down")).toStrictEqual({
      _tag: "Reversed",
      issued: "up",
      judged: "down",
      counted: true,
    });
    expect(outcome(twoOutcomes, "down", "up")).toStrictEqual({
      _tag: "Reversed",
      issued: "down",
      judged: "up",
      counted: false,
    });
  });

  it("counts only the exact counted pair in a larger set", () => {
    const three: OutcomeSet<"a" | "b" | "c"> = {
      outcomes: ["a", "b", "c"],
      countedError: { issued: "a", judged: "b" },
    };
    expect(outcome(three, "a", "b")).toMatchObject({ _tag: "Reversed", counted: true });
    expect(outcome(three, "a", "c")).toMatchObject({ _tag: "Reversed", counted: false });
    expect(outcome(three, "c", "b")).toMatchObject({ _tag: "Reversed", counted: false });
  });

  it("throws a RangeError for a value outside the set", () => {
    const loose: OutcomeSet<string> = twoOutcomes;
    expect(() => outcome(loose, "maybe", "up")).toThrow(RangeError);
    expect(() => outcome(loose, "up", "maybe")).toThrow(RangeError);
  });

  it("throws a RangeError for a malformed counted error", () => {
    const outside: OutcomeSet<string> = { outcomes: ["up", "down"], countedError: { issued: "up", judged: "maybe" } };
    const same: OutcomeSet<string> = { outcomes: ["up", "down"], countedError: { issued: "up", judged: "up" } };
    expect(() => outcome(outside, "up", "up")).toThrow(RangeError);
    expect(() => outcome(same, "up", "down")).toThrow(RangeError);
  });
});

describe("outcome with the stub pack (REQ-383)", () => {
  it("counts the stub's error, a refusal judged as yes, and not the opposite reversal", () => {
    expect(outcome(stubPack, "no", "yes")).toStrictEqual({
      _tag: "Reversed",
      issued: "no",
      judged: "yes",
      counted: true,
    });
    expect(outcome(stubPack, "yes", "no")).toStrictEqual({
      _tag: "Reversed",
      issued: "yes",
      judged: "no",
      counted: false,
    });
    expect(outcome(stubPack, "yes", "yes")).toStrictEqual({ _tag: "Agree", outcome: "yes" });
  });
});
