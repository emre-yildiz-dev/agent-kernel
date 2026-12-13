/**
 * The seed command's pure parts (story 52, REQ-203, REQ-204, REQ-554): its flags and defaults, its lines, and the
 * refusal lines that name every reason of the gate.
 */
import { describe, expect, it } from "@effect/vitest";
import { Cause } from "effect";
import { GateRefused, parseSeedArguments, refusalLines, seedLine } from "../src/commands/seed.js";

describe("parseSeedArguments", () => {
  it("gives the architecture's seed history by default", () => {
    expect(parseSeedArguments([])).toEqual({
      shape: { kindCount: 600, otherCount: 100, kindAcceptablePercent: 90, subKindPercent: 2, wrongAcceptances: 0 },
      seed: 52,
      prefix: "SEED",
      server: undefined,
      waitSeconds: 1800,
    });
  });

  it("reads --name value and --name=value", () => {
    expect(
      parseSeedArguments([
        "--kind-count",
        "30",
        "--other-count=0",
        "--kind-acceptable-percent",
        "100",
        "--sub-kind-percent=5",
        "--wrong-acceptances",
        "1",
        "--seed=9",
        "--prefix",
        "S52A",
        "--server",
        "http://x:1",
        "--wait-seconds",
        "60",
      ]),
    ).toEqual({
      shape: { kindCount: 30, otherCount: 0, kindAcceptablePercent: 100, subKindPercent: 5, wrongAcceptances: 1 },
      seed: 9,
      prefix: "S52A",
      server: "http://x:1",
      waitSeconds: 60,
    });
  });

  it("refuses unknown, repeated, valueless and out-of-range flags, bare words, and a sub-kind larger than its kind", () => {
    for (const argv of [
      ["--count", "1"],
      ["--seed", "1", "--seed", "2"],
      ["--seed"],
      ["--seed="],
      ["seed"],
      ["--kind-acceptable-percent", "101"],
      ["--sub-kind-percent", "-1"],
      ["--kind-count", "1.5"],
      ["--kind-count", "1", "--wrong-acceptances", "2"],
      ["--wait-seconds", "86401"],
    ]) {
      expect(parseSeedArguments(argv), argv.join(" ")).toBeUndefined();
    }
  });
});

describe("the seed's lines", () => {
  it("prints the judged acceptances and the wrong ones", () => {
    expect(seedLine(437, 0)).toBe("seed judged acceptances 437 wrong 0");
  });

  it("REQ-554: names every reason of the gate, one line each", () => {
    expect(
      refusalLines(Cause.fail(new GateRefused({ reasons: ["WrongAcceptance", "TooFewJudgedAcceptances"] }))),
    ).toEqual(["seed refused: WrongAcceptance", "seed refused: TooFewJudgedAcceptances"]);
    expect(refusalLines(Cause.fail({ _tag: "NotSimulation" }))).toEqual(["seed refused: NotSimulation"]);
    expect(refusalLines(Cause.die(new Error("secret text")))).toEqual(["seed refused: Defect"]);
  });
});
