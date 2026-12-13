import { describe, expect, it } from "@effect/vitest";
import { type Direction, loosens } from "@kernel/kernel/rules/loosens";
import { defaultSettingValues } from "@kernel/kernel/settings/SettingValues";

const higher = { direction: "stricter-when-higher" } as const;
const lower = { direction: "stricter-when-lower" } as const;
const never = { direction: "never-loosens" } as const;

describe("loosens (REQ-229)", () => {
  it("a threshold stricter when higher loosens only when lowered", () => {
    expect(loosens(higher, 0.8, 0.7)).toBe(true);
    expect(loosens(higher, 0.8, 0.9)).toBe(false);
    expect(loosens(higher, 0.8, 0.8)).toBe(false);
  });

  it("a cap stricter when lower loosens only when raised", () => {
    expect(loosens(lower, 6, 7)).toBe(true);
    expect(loosens(lower, 6, 5)).toBe(false);
    expect(loosens(lower, 6, 6)).toBe(false);
  });

  it("a setting that never loosens never does, whatever the change", () => {
    expect(loosens(never, 90, 200)).toBe(false);
    expect(loosens(never, ["kind-a"], ["kind-a", "kind-b"])).toBe(false);
    expect(loosens(never, 90, "anything")).toBe(false);
  });

  it("a structure of the same shape compares leaf by leaf", () => {
    expect(loosens(higher, { perDay: 90 }, { perDay: 80 })).toBe(true);
    expect(loosens(higher, { perDay: 90 }, { perDay: 100 })).toBe(false);
    expect(loosens(higher, { a: 1, b: 2 }, { b: 3, a: 0 })).toBe(true);
    expect(loosens(higher, { a: 1, name: "x" }, { name: "x", a: 2 })).toBe(false);
  });

  it("a directional change that cannot be compared counts as loosening", () => {
    expect(loosens(higher, { perDay: 90 }, { perDay: 90, perWeek: 1 })).toBe(true);
    expect(loosens(higher, { perDay: 90 }, { perHour: 90 })).toBe(true);
    expect(loosens(higher, [1, 2], [1, 2, 3])).toBe(true);
    expect(loosens(lower, 6, "6")).toBe(true);
    expect(loosens(lower, { name: "x" }, { name: "y" })).toBe(true);
    expect(loosens(lower, [1], { 0: 1 })).toBe(true);
    expect(loosens(lower, null, 1)).toBe(true);
    expect(loosens(lower, 6, Number.NaN)).toBe(true);
  });

  it("an unchanged structure loosens nothing", () => {
    expect(loosens(higher, defaultSettingValues.burnIn, structuredClone(defaultSettingValues.burnIn))).toBe(false);
    expect(loosens(lower, null, null)).toBe(false);
  });

  it("a first value loosens nothing", () => {
    const all: ReadonlyArray<Direction> = ["stricter-when-higher", "stricter-when-lower", "never-loosens"];
    for (const direction of all) expect(loosens({ direction }, undefined, 1)).toBe(false);
  });
});

describe("loosens on the real setting shapes (REQ-229)", () => {
  const values = defaultSettingValues;

  it("intakeThreshold, a probability stricter when higher", () => {
    expect(loosens(higher, values.intakeThreshold, 0.7)).toBe(true);
    expect(loosens(higher, values.intakeThreshold, 0.9)).toBe(false);
  });

  it("earnedKindsCap, a count stricter when lower", () => {
    expect(loosens(lower, values.earnedKindsCap, 7)).toBe(true);
    expect(loosens(lower, values.earnedKindsCap, 5)).toBe(false);
  });

  it("mixedInPercent, a percent stricter when higher", () => {
    expect(loosens(higher, values.mixedInPercent, 20)).toBe(true);
    expect(loosens(higher, values.mixedInPercent, 30)).toBe(false);
  });

  it("burnIn, a struct with an array of steps, stricter when higher", () => {
    const burnIn = values.burnIn;
    const lowered = { ...burnIn, steps: [{ untilJudged: 300, percent: 20 }, burnIn.steps[1]] };
    const raised = { ...burnIn, thenPercent: 6 };
    const stepAdded = { ...burnIn, steps: [...burnIn.steps, { untilJudged: 900, percent: 7 }] };
    const stepRemoved = { ...burnIn, steps: burnIn.steps.slice(0, 1) };
    expect(loosens(higher, burnIn, lowered)).toBe(true);
    expect(loosens(higher, burnIn, raised)).toBe(false);
    expect(loosens(higher, burnIn, stepAdded)).toBe(true);
    expect(loosens(higher, burnIn, stepRemoved)).toBe(true);
  });

  it("runBudgets, a struct with a record by identity, stricter when lower", () => {
    const budgets = values.runBudgets;
    expect(loosens(lower, budgets, { ...budgets, defaultMicroUsd: 60_000 })).toBe(true);
    expect(loosens(lower, budgets, { ...budgets, byIdentity: { ...budgets.byIdentity, analyst: 40_000 } })).toBe(false);
    expect(loosens(lower, budgets, { ...budgets, byIdentity: { distiller: 50_000 } })).toBe(true);
    expect(loosens(lower, budgets, { ...budgets, byIdentity: { ...budgets.byIdentity, decider: 10_000 } })).toBe(true);
  });

  it("callTimeouts, a struct of numbers, stricter when lower", () => {
    const timeouts = values.callTimeouts;
    expect(loosens(lower, timeouts, { ...timeouts, teacherMs: 180_000 })).toBe(true);
    expect(loosens(lower, timeouts, { ...timeouts, scoringMs: 10_000 })).toBe(false);
  });

  it("kindsBeingEarned, an array of kinds, never loosens; under a direction a changed list cannot be compared", () => {
    expect(loosens(never, values.kindsBeingEarned, ["kind-a"])).toBe(false);
    expect(loosens(higher, ["kind-a"], ["kind-b"])).toBe(true);
    expect(loosens(higher, ["kind-a"], ["kind-a"])).toBe(false);
  });

  it("goldenSet loaded and queueCapacity raised, both never loosen", () => {
    const loaded = [{ jobId: "01937a00-0000-7000-8000-000000000001", kind: "kind-a" }];
    expect(loosens(never, values.goldenSet, loaded)).toBe(false);
    expect(loosens(never, values.queueCapacity, 200)).toBe(false);
  });
});
