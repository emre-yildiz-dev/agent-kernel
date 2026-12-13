/**
 * The direction table and the burn-in Schema (story 23, REQ-450, REQ-463).
 */
import { describe, expect, expectTypeOf, it } from "@effect/vitest";
import { JobId } from "@kernel/domain/ids";
import { Kind } from "@kernel/domain/vocabulary";
import { loosens } from "@kernel/kernel/rules/loosens";
import { samplingRate } from "@kernel/kernel/rules/samplingRate";
import { settingDirections } from "@kernel/kernel/settings/directions";
import { defaultSettingValues, SettingValues } from "@kernel/kernel/settings/SettingValues";
import {
  bootstrapOnlySettingNames,
  declarationOf,
  isSettingName,
  reservedSettingNames,
} from "@kernel/kernel/settings/settingNames";
import { Exit, Schema } from "effect";

const declared = (name: keyof SettingValues) => {
  const declaration = declarationOf(name);
  if (declaration === undefined) throw new Error(`${name} declares no direction`);
  return declaration;
};

describe("REQ-450: every setting declares a direction", () => {
  it("has one line per key of SettingValues, and no other", () => {
    expect(Object.keys(settingDirections).sort()).toEqual(Object.keys(SettingValues.fields).sort());
    expectTypeOf<keyof typeof settingDirections>().toEqualTypeOf<keyof SettingValues>();
    for (const name of Object.keys(SettingValues.fields) as Array<keyof SettingValues>) {
      expect(["stricter-when-higher", "stricter-when-lower", "never-loosens"]).toContain(declared(name).direction);
    }
  });

  it("declares the architect's table (architecture 1.5.9)", () => {
    const byDirection = (direction: string) =>
      Object.entries(settingDirections)
        .filter(([, declaration]) => declaration.direction === direction)
        .map(([name]) => name)
        .sort();
    expect(byDirection("stricter-when-higher")).toEqual(
      ["intakeThreshold", "burnIn", "mixedInPercent", "queueCapacity", "imageEstimateTokens"].sort(),
    );
    expect(byDirection("stricter-when-lower")).toEqual(
      [
        "rollingWindowDays",
        "earnedKindsCap",
        "precedentCapacity",
        "dailyCapMicroUsd",
        "runBudgets",
        "callTimeouts",
        "transientRetries",
        "watchdogMinutes",
        "imageMaxBytes",
        "questionRowCap",
        "questionsPerDay",
      ].sort(),
    );
    expect(byDirection("never-loosens")).toEqual(["goldenSet", "kindsBeingEarned"]);
  });

  it("raising the queue capacity, loading the golden set and naming a kind as being earned loosen nothing", () => {
    expect(loosens(declared("queueCapacity"), 90, 200)).toBe(false);
    expect(loosens(declared("queueCapacity"), 90, 60)).toBe(true);
    const goldenSet = [{ jobId: JobId.make(Bun.randomUUIDv7()), kind: Kind.make("kind-a") }];
    expect(loosens(declared("goldenSet"), [], goldenSet)).toBe(false);
    expect(loosens(declared("kindsBeingEarned"), [], ["kind-a"])).toBe(false);
  });

  it("lowering the per-image estimate loosens; raising it does not (REQ-490)", () => {
    expect(loosens(declared("imageEstimateTokens"), 3_300, 3_299)).toBe(true);
    expect(loosens(declared("imageEstimateTokens"), 3_300, 3_301)).toBe(false);
  });

  it("lowering the intake threshold loosens; raising a cap loosens", () => {
    expect(loosens(declared("intakeThreshold"), 0.8, 0.5)).toBe(true);
    expect(loosens(declared("intakeThreshold"), 0.8, 0.9)).toBe(false);
    expect(loosens(declared("earnedKindsCap"), 6, 7)).toBe(true);
  });

  it("the reserved names declare never-loosens; an unknown name declares nothing", () => {
    expect([...reservedSettingNames].sort()).toEqual(
      [
        "analystModel",
        "anchorDate",
        "mode",
        "policy",
        "priceList",
        "scoringModel",
        "teacherModel",
        "workingDay",
      ].sort(),
    );
    for (const name of reservedSettingNames) expect(declarationOf(name)).toEqual({ direction: "never-loosens" });
    expect(declarationOf("nope")).toBeUndefined();
    // Story 73: the bootstrap-only names are no setting names.
    for (const name of bootstrapOnlySettingNames) {
      expect(isSettingName(name)).toBe(false);
      expect(declarationOf(name)).toBeUndefined();
    }
  });
});

describe("REQ-463: the burn-in steps strictly ascend", () => {
  const decodes = (burnIn: unknown) => Exit.isSuccess(Schema.decodeUnknownExit(SettingValues.fields.burnIn)(burnIn));

  it("accepts the default and ascending steps", () => {
    expect(decodes(defaultSettingValues.burnIn)).toBe(true);
    expect(decodes({ steps: [], thenPercent: 5 })).toBe(true);
    expect(decodes({ steps: [{ untilJudged: 100, percent: 30 }], thenPercent: 5 })).toBe(true);
    expect(Exit.isSuccess(Schema.decodeUnknownExit(SettingValues)(defaultSettingValues))).toBe(true);
  });

  it("refuses steps that descend or repeat, which the sampling rate would refuse", () => {
    const descending = {
      steps: [
        { untilJudged: 300, percent: 25 },
        { untilJudged: 200, percent: 10 },
      ],
      thenPercent: 5,
    };
    const repeating = {
      steps: [
        { untilJudged: 300, percent: 25 },
        { untilJudged: 300, percent: 10 },
      ],
      thenPercent: 5,
    };
    expect(decodes(descending)).toBe(false);
    expect(decodes(repeating)).toBe(false);
    expect(() => samplingRate(descending, 0)).toThrow(RangeError);
  });
});
