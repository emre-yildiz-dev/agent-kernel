/**
 * The drill command's pure parts (story 53, REQ-206, REQ-207): its flags, split between the drill and the seed, and its
 * refusal lines; and the arithmetic of the alarm on the drill's expected counts. The expectation is built from expected
 * counts with the kernel's own `windowFires` and burn-in rate; only the opt-in test (`just test-drill`) asserts a real
 * `KindDemoted`.
 */
import { describe, expect, it } from "@effect/vitest";
import { windowFires } from "@kernel/kernel/rules/alarm";
import { samplingRate } from "@kernel/kernel/rules/samplingRate";
import { defaultSettingValues } from "@kernel/kernel/settings/SettingValues";
import {
  type DrillDayShape,
  defaultDrillDayShape,
  drillDayCounts,
  MAIN_ACCEPTABLE_PERCENT,
} from "@kernel/sim/drill/day";
import { Cause } from "effect";
import { drillRefusalLines, NoDemotion, parseDrillArguments } from "../src/commands/drill.js";
import { GateRefused } from "../src/commands/seed.js";

describe("parseDrillArguments", () => {
  it("gives the defaults: 400 a day, 67% fuel, share 4% + 3 a day, 15 days, seed 53, prefix DRILL; the seed gets nothing", () => {
    expect(parseDrillArguments([])).toEqual({
      shape: { volume: 400, kindPercent: 67, shareStart: 4, shareStep: 3 },
      maxDays: 15,
      daySeed: 53,
      dayPrefix: "DRILL",
      server: undefined,
      waitSeconds: 1800,
      seedArgv: [],
    });
  });

  it("keeps the drill's own flags and passes the seed's, and the shared ones, to the seed under their names", () => {
    const options = parseDrillArguments([
      "--kind-count",
      "480",
      "--other-count=0",
      "--kind-acceptable-percent",
      "100",
      "--day-volume",
      "40",
      "--day-kind-percent=100",
      "--share-start",
      "50",
      "--share-step",
      "0",
      "--max-days",
      "8",
      "--day-prefix",
      "T53",
      "--server",
      "http://x:1",
      "--wait-seconds",
      "900",
    ]);
    expect(options).toMatchObject({
      shape: { volume: 40, kindPercent: 100, shareStart: 50, shareStep: 0 },
      maxDays: 8,
      dayPrefix: "T53",
      server: "http://x:1",
      waitSeconds: 900,
    });
    expect(options?.seedArgv).toEqual([
      "--kind-count=480",
      "--other-count=0",
      "--kind-acceptable-percent=100",
      "--server=http://x:1",
      "--wait-seconds=900",
    ]);
  });

  it("refuses unknown, repeated and valueless flags, bare words, out-of-range values and seed flags the seed refuses", () => {
    for (const argv of [
      ["--count", "1"],
      ["--day-volume", "1", "--day-volume", "2"],
      ["--max-days"],
      ["--max-days="],
      ["drill"],
      ["--day-volume", "0"],
      ["--day-kind-percent", "101"],
      ["--share-start", "2"],
      ["--share-start", "90", "--share-step", "10", "--max-days", "3"],
      ["--max-days", "0"],
      ["--kind-acceptable-percent", "101"],
      ["--wait-seconds", "86401"],
    ]) {
      expect(parseDrillArguments(argv), argv.join(" ")).toBeUndefined();
    }
  });
});

describe("drillRefusalLines", () => {
  it("names the tag; a gate the seed refuses prints the seed's own lines", () => {
    expect(drillRefusalLines(Cause.fail(new NoDemotion()))).toEqual(["drill refused: NoDemotion"]);
    expect(drillRefusalLines(Cause.die("boom"))).toEqual(["drill refused: Defect"]);
    expect(drillRefusalLines(Cause.fail(new GateRefused({ reasons: ["WrongAcceptance"] })))).toEqual([
      "seed refused: WrongAcceptance",
    ]);
  });
});

/**
 * The drill index (0 for the signing day) of the close that demotes the kind on expected counts, or undefined within
 * `days`. Day i's solo acceptances (the main sub-kind's acceptable share and every weak receipt, which the weak version
 * accepts) are drawn at the burn-in rate; its expected judged wrong acceptances are the rate times its reject-deserving
 * receipts. Verdicts lag one close: day i's are judged on day i + 1 and counted by that day's close, over the 5-day
 * window (asOf − 5, asOf]. Counts are rounded down for errors, so the expectation is conservative.
 */
const expectedDemotion = (shape: DrillDayShape, days: number): number | undefined => {
  const judgedOn = new Map<number, { judged: number; wrong: number }>();
  let judgedSinceEarned = 0;
  for (let i = 0; i < days; i++) {
    const counts = drillDayCounts(shape, i);
    const rate = samplingRate(defaultSettingValues.burnIn, Math.floor(judgedSinceEarned)) / 100;
    const acceptances = (counts.main * MAIN_ACCEPTABLE_PERCENT) / 100 + counts.weak;
    const judged = acceptances * rate;
    judgedSinceEarned += judged;
    judgedOn.set(i + 1, { judged, wrong: counts.rejectDeserving * rate });
    let windowJudged = 0;
    let windowWrong = 0;
    for (let day = i - 4; day <= i; day++) {
      windowJudged += judgedOn.get(day)?.judged ?? 0;
      windowWrong += judgedOn.get(day)?.wrong ?? 0;
    }
    if (windowFires(Math.floor(windowWrong), Math.round(windowJudged)).fires) return i;
  }
  return undefined;
};

describe("the alarm on the drill's expected counts (REQ-207, beat 4)", () => {
  it("the default schedule fires the 5-day window by the 5th solo day", () => {
    const day = expectedDemotion(defaultDrillDayShape, 15);
    expect(day).toBeDefined();
    expect(day ?? Infinity).toBeLessThanOrEqual(4);
  });

  it("control: a flat share of 3% (two reject-deserving receipts a day) fires nothing within 15 days", () => {
    expect(expectedDemotion({ volume: 400, kindPercent: 67, shareStart: 3, shareStep: 0 }, 15)).toBeUndefined();
  });

  it("the opt-in test's scaled shape fires within its bound of 8 days", () => {
    const day = expectedDemotion({ volume: 40, kindPercent: 100, shareStart: 50, shareStep: 0 }, 8);
    expect(day).toBeDefined();
    expect(day ?? Infinity).toBeLessThan(8);
  });
});
