/**
 * The day command's pure parts (story 41, REQ-174): its flags and defaults, and the line it prints.
 */
import { describe, expect, it } from "@effect/vitest";
import { dayLine, parseDayArguments } from "../src/commands/day.js";

describe("parseDayArguments", () => {
  it("gives the defaults: 20 receipts, seed 41, prefix DAY, wait 420 s, being earned on", () => {
    expect(parseDayArguments([])).toEqual({
      count: 20,
      seed: 41,
      prefix: "DAY",
      server: undefined,
      waitSeconds: 420,
      beingEarned: true,
    });
  });

  it("reads --name value and --name=value", () => {
    expect(
      parseDayArguments([
        "--count",
        "12",
        "--seed=7",
        "--prefix",
        "W",
        "--server",
        "http://x:1",
        "--being-earned=false",
      ]),
    ).toEqual({ count: 12, seed: 7, prefix: "W", server: "http://x:1", waitSeconds: 420, beingEarned: false });
  });

  it("refuses an unknown, repeated or valueless flag, a bare word, and a value out of range", () => {
    expect(parseDayArguments(["--nope", "1"])).toBeUndefined();
    expect(parseDayArguments(["--count", "1", "--count", "2"])).toBeUndefined();
    expect(parseDayArguments(["--count"])).toBeUndefined();
    expect(parseDayArguments(["day"])).toBeUndefined();
    expect(parseDayArguments(["--count", "-1"])).toBeUndefined();
    expect(parseDayArguments(["--wait-seconds", "86401"])).toBeUndefined();
    expect(parseDayArguments(["--being-earned", "yes"])).toBeUndefined();
  });
});

describe("dayLine", () => {
  it("prints the day, the drawn count and the verdict count", () => {
    expect(dayLine(3, 5, 5)).toBe("day 3 drawn 5 verdicts 5");
  });
});
