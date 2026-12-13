import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import type { PromotionSigned } from "@kernel/domain/events/ladder";
import type { replayEndedOf } from "@kernel/domain/events/promotion";
import type { QueueDrawn } from "@kernel/domain/events/queue";
import type { verdictReceivedOf } from "@kernel/domain/events/verdicts";
import type { decisionIssuedOf, KindDerived } from "@kernel/domain/events/walk";
import { BundleVersionId, JobId, PromotionId, ReviewId, RunId, UserId } from "@kernel/domain/ids";
import { Kind, WorkingDay } from "@kernel/domain/vocabulary";
import { alarm, alarmWindows, isCounted, windowFires } from "@kernel/kernel/rules/alarm";
import type { RecordedEvent } from "@kernel/kernel/rules/judgedPool";
import type { OutcomeSet } from "@kernel/kernel/rules/outcome";
import { stubPack } from "@kernel/test-utils/stubPack";

// A neutral two-outcome set, local to this test: the counted error is "up" issued, "down" judged.
const twoOutcomes: OutcomeSet<"up" | "down"> = {
  outcomes: ["up", "down"],
  countedError: { issued: "up", judged: "down" },
};

const id = (n: number) => `0190a5c0-0000-7000-8000-${n.toString().padStart(12, "0")}`;
const job = (n: number): JobId => JobId.make(id(n));
const run = RunId.make(id(999_000));
const v1 = BundleVersionId.make(id(999_001));
const v2 = BundleVersionId.make(id(999_002));
const operator = UserId.make(id(999_003));
const judge = UserId.make(id(999_004));
const kindA = Kind.make("kind-a");
const kindB = Kind.make("kind-b");

const at = <E extends { readonly _tag: string }>(workingDay: number, event: E): RecordedEvent => ({
  workingDay,
  event,
});

const student = { _tag: "Run", runId: run, level: "student" } as const;
const teacher = { _tag: "Run", runId: run, level: "teacher" } as const;
const byRule = { _tag: "Rule", rule: "a-rule" } as const;
type By = typeof student | typeof teacher | typeof byRule;

const signed = (day: number, kinds: ReadonlyArray<Kind> = [kindA], version = v1) =>
  at<PromotionSigned>(day, {
    _tag: "PromotionSigned",
    promotionId: PromotionId.make(id(998_000 + day)),
    bundleVersionId: version,
    kinds,
    reviewId: ReviewId.make(id(997_000 + day)),
    signer: operator,
  });
const demoted = (day: number) =>
  at(day, { _tag: "KindDemoted", kind: kindA, bundleVersionId: v1, windowDays: 5, countedErrors: 3, judged: 60 });
const overridden = (day: number, earned: boolean) =>
  at(day, { _tag: "KindOverridden", kind: kindA, earned, by: operator, reason: "a reason" });

const kindOf = (day: number, n: number, kind = kindA) => at(day, { _tag: "KindDerived", jobId: job(n), kind });
const issued = (day: number, n: number, outcome: string, by: By = student) =>
  at(day, { _tag: "DecisionIssued", jobId: job(n), outcome, by });
const verdict = (day: number, n: number, value: string) =>
  at(day, { _tag: "VerdictReceived", jobId: job(n), verdict: value });

/** One job of kind A issued `outcome` by `by` on `day` and judged on the same day: wrong when `wrong`. */
const judgedJob = (n: number, day: number, wrong: boolean, by: By = student, outcome: "up" | "down" = "up") => {
  const other = outcome === "up" ? "down" : "up";
  return [kindOf(day, n), issued(day, n, outcome, by), verdict(day, n, wrong ? other : outcome)];
};

let next = 1;
/**
 * 12 judged solo jobs per working day over [from, to], issued the counted error's `issued` outcome; on each day named
 * in `wrongOn`, that many of them are counted errors.
 */
const days = (from: number, to: number, wrongOn: Readonly<Record<number, number>> = {}) => {
  const events: Array<RecordedEvent> = [];
  for (let day = from; day <= to; day++) {
    const wrong = wrongOn[day] ?? 0;
    for (let i = 0; i < 12; i++) events.push(...judgedJob(next++, day, i < wrong));
  }
  return events;
};

const windowOf = (result: ReturnType<typeof alarm>, windowDays: number) => {
  const window = result.windows.find((w) => w.windowDays === windowDays);
  if (window === undefined) throw new Error(`no window of ${windowDays} days`);
  return window;
};

const counts = (result: ReturnType<typeof alarm>) =>
  result.windows.map((w) => [w.windowDays, w.judged, w.countedErrors, w.fires]);

describe("alarm (REQ-198)", () => {
  it("fires over 5 working days at 3 counted errors in 60 judged solo", () => {
    const result = alarm(twoOutcomes, [signed(0), ...days(1, 5, { 1: 3 })], { kind: kindA, asOf: 5 });
    expect(windowOf(result, 5)).toMatchObject({ judged: 60, countedErrors: 3, fires: true });
    expect(result.fired?.windowDays).toBe(5);
  });

  it("does not fire at 2 counted errors in 60", () => {
    const result = alarm(twoOutcomes, [signed(0), ...days(1, 5, { 1: 2 })], { kind: kindA, asOf: 5 });
    expect(windowOf(result, 5)).toMatchObject({ judged: 60, countedErrors: 2, fires: false });
    expect(result).not.toHaveProperty("fired");
  });
});

describe("alarm thresholds (REQ-200)", () => {
  const asOf = 20;
  const run20 = (from: number, wrongOn: Record<number, number>) =>
    alarm(twoOutcomes, [signed(0), ...days(from, asOf, wrongOn)], { kind: kindA, asOf });

  it("3 in 60 fires in the 5-day window", () => {
    const result = run20(16, { 16: 3 });
    expect(windowOf(result, 5)).toMatchObject({ judged: 60, countedErrors: 3, fires: true });
    expect(result.fired?.windowDays).toBe(5);
  });

  it("4 in 120 fires in the 10-day window, with the 5-day window seeing none", () => {
    const result = run20(11, { 11: 2, 12: 2 });
    expect(windowOf(result, 5)).toMatchObject({ judged: 60, countedErrors: 0, fires: false });
    expect(windowOf(result, 10)).toMatchObject({ judged: 120, countedErrors: 4, fires: true });
    expect(result.fired?.windowDays).toBe(10);
  });

  it("6 in 240 fires in the 20-day window, with the shorter windows seeing none", () => {
    const result = run20(1, { 1: 2, 2: 2, 3: 2 });
    expect(counts(result)).toStrictEqual([
      [5, 60, 0, false],
      [10, 120, 0, false],
      [20, 240, 6, true],
    ]);
    expect(result.fired?.windowDays).toBe(20);
  });

  it("one fewer in each window fires in no window", () => {
    const cases = [run20(16, { 16: 2 }), run20(11, { 11: 2, 12: 1 }), run20(1, { 1: 2, 2: 2, 3: 1 })];
    expect(cases.map((result) => windowOf(result, 5).countedErrors)).toStrictEqual([2, 0, 0]);
    expect(windowOf(cases[1] ?? run20(1, {}), 10).countedErrors).toBe(3);
    expect(windowOf(cases[2] ?? run20(1, {}), 20).countedErrors).toBe(5);
    for (const result of cases) {
      expect(result.windows.every((w) => !w.fires)).toBe(true);
      expect(result).not.toHaveProperty("fired");
    }
  });

  it("orders the windows 5, 10, 20", () => {
    expect(run20(16, {}).windows.map((w) => w.windowDays)).toStrictEqual([...alarmWindows]);
  });
});

describe("alarm population (REQ-199)", () => {
  const baseline = () => [signed(0), ...days(1, 5, { 1: 2 })];

  it("isCounted: a student run's decision after the kind was last earned, on a job not drawn golden", () => {
    const golden = new Set<string>([job(2)]);
    const decision = { jobId: job(1), by: student, position: 5 };
    expect(isCounted(decision, 4, golden)).toBe(true);
    expect(isCounted({ ...decision, by: teacher }, 4, golden)).toBe(false);
    expect(isCounted({ ...decision, by: byRule }, 4, golden)).toBe(false);
    expect(isCounted(decision, 5, golden)).toBe(false);
    expect(isCounted(decision, undefined, golden)).toBe(false);
    expect(isCounted({ ...decision, jobId: job(2) }, 4, golden)).toBe(false);
  });

  it("counts none of the teacher-run, rule-issued, golden-drawn, replay-only and other-outcome wrong jobs", () => {
    const drawn: QueueDrawn = {
      _tag: "QueueDrawn",
      workingDay: WorkingDay.make(3),
      items: [{ jobId: job(9_003), stratum: "golden" }],
      excess: 0,
      inputs: {
        queueCapacity: 90,
        mixedInPercent: 25,
        burnIn: { steps: [], thenPercent: 5 },
        goldenSet: [],
        kindsBeingEarned: [],
        earnedKinds: [],
        rates: [],
      },
      recordPosition: 0,
    };
    const excluded = [
      ...judgedJob(9_001, 3, true, teacher),
      ...judgedJob(9_002, 3, true, byRule),
      ...judgedJob(9_003, 3, true),
      at(3, drawn),
      kindOf(3, 9_004),
      at(3, { _tag: "ReplayEnded", jobId: job(9_004), bundleVersionId: v1, result: "up" }),
      verdict(3, 9_004, "down"),
      ...judgedJob(9_005, 3, true, student, "down"),
    ];
    const before = alarm(twoOutcomes, baseline(), { kind: kindA, asOf: 5 });
    const after = alarm(twoOutcomes, [...baseline(), ...excluded], { kind: kindA, asOf: 5 });
    expect(windowOf(before, 5)).toMatchObject({ judged: 60, countedErrors: 2, fires: false });
    expect(counts(after)).toStrictEqual(counts(before));
    expect(after).not.toHaveProperty("fired");
  });

  it("control: one more wrong solo job on the same baseline fires", () => {
    const result = alarm(twoOutcomes, [...baseline(), ...judgedJob(9_006, 3, true)], { kind: kindA, asOf: 5 });
    expect(windowOf(result, 5)).toMatchObject({ judged: 61, countedErrors: 3, fires: true });
  });

  it("has empty windows for a kind never earned", () => {
    const result = alarm(twoOutcomes, [signed(0, [kindB]), ...days(1, 5, { 1: 3 })], { kind: kindA, asOf: 5 });
    expect(result.windows.every((w) => w.judged === 0 && w.countedErrors === 0 && !w.fires)).toBe(true);
    expect(alarm(twoOutcomes, days(1, 5, { 1: 3 }), { kind: kindA, asOf: 5 }).windows[0]?.judged).toBe(0);
  });

  it("starts with empty windows when the kind is earned again by a new promotion", () => {
    const history = [signed(0), ...days(1, 5, { 1: 3 })];
    expect(alarm(twoOutcomes, history, { kind: kindA, asOf: 5 }).fired?.windowDays).toBe(5);
    const again = [...history, demoted(5), signed(5, [kindA], v2)];
    const result = alarm(twoOutcomes, again, { kind: kindA, asOf: 5 });
    expect(result.windows.every((w) => w.judged === 0 && !w.fires)).toBe(true);
    expect(result).not.toHaveProperty("fired");
  });

  it("starts with empty windows when the kind is restored by an override", () => {
    const again = [signed(0), ...days(1, 5, { 1: 3 }), demoted(5), overridden(5, true)];
    const result = alarm(twoOutcomes, again, { kind: kindA, asOf: 5 });
    expect(result.windows.every((w) => w.judged === 0 && !w.fires)).toBe(true);
  });

  it("counts the decisions made after the kind is earned again", () => {
    const again = [signed(0), ...days(1, 5, { 1: 3 }), demoted(5), signed(5, [kindA], v2), ...days(6, 6, { 6: 3 })];
    const result = alarm(twoOutcomes, again, { kind: kindA, asOf: 6 });
    expect(windowOf(result, 5)).toMatchObject({ judged: 12, countedErrors: 3, fires: true });
  });

  it("counts the decisions made after a restoring override", () => {
    const again = [signed(0), ...days(1, 5, { 1: 3 }), demoted(5), overridden(5, true), ...days(6, 10, { 6: 3 })];
    const result = alarm(twoOutcomes, again, { kind: kindA, asOf: 10 });
    expect(windowOf(result, 5)).toMatchObject({ judged: 60, countedErrors: 3, fires: true });
    expect(windowOf(result, 10)).toMatchObject({ judged: 60, countedErrors: 3 });
    expect(result.fired?.windowDays).toBe(5);
  });

  it("keeps a reversal other than the counted error in judged, not in countedErrors", () => {
    // A local three-outcome set: the counted error is "a" issued, "b" judged; "a" judged "c" is another reversal.
    const threeOutcomes: OutcomeSet<"a" | "b" | "c"> = {
      outcomes: ["a", "b", "c"],
      countedError: { issued: "a", judged: "b" },
    };
    const events: Array<RecordedEvent> = [signed(0)];
    for (let i = 0; i < 60; i++) {
      const n = 7_000 + i;
      const day = 1 + (i % 5);
      const value = i < 2 ? "b" : i < 7 ? "c" : "a";
      events.push(kindOf(day, n), issued(day, n, "a"), verdict(day, n, value));
    }
    const result = alarm(threeOutcomes, events, { kind: kindA, asOf: 5 });
    expect(windowOf(result, 5)).toMatchObject({ judged: 60, countedErrors: 2, fires: false });
    expect(result).not.toHaveProperty("fired");
  });
});

describe("alarm with the stub pack (REQ-383)", () => {
  // Events typed from the domain's own Schemas, so a record's events are assignable to RecordedEvent.
  type Issued = ReturnType<typeof decisionIssuedOf<typeof stubPack>>["Type"];
  type Judged = ReturnType<typeof verdictReceivedOf<typeof stubPack>>["Type"];
  type Replayed = ReturnType<typeof replayEndedOf<typeof stubPack>>["Type"];
  const derived = (n: number): KindDerived => ({ _tag: "KindDerived", jobId: job(n), kind: kindA, basis: { x: "y" } });
  const decided = (n: number, outcome: "yes" | "no"): Issued => ({
    _tag: "DecisionIssued",
    jobId: job(n),
    outcome,
    reason: "a reason",
    provisional: true,
    by: { _tag: "Run", runId: run, level: "student" },
  });
  const judged = (n: number, value: "yes" | "no"): Judged => ({
    _tag: "VerdictReceived",
    jobId: job(n),
    judge,
    verdict: value,
    form: { note: "" },
  });
  const replayed: Replayed = { _tag: "ReplayEnded", jobId: job(8_999), bundleVersionId: v1, result: "would-pass-up" };

  /** 60 jobs issued "no" over 5 days, `wrong` of them judged "yes"; and 5 "yes" judged "no", the other reversal. */
  const stubHistory = (wrong: number): ReadonlyArray<RecordedEvent> => {
    const events: Array<RecordedEvent> = [signed(0), at(1, replayed)];
    for (let i = 0; i < 60; i++) {
      const n = 8_000 + i;
      const day = 1 + (i % 5);
      events.push(at(day, derived(n)), at(day, decided(n, "no")), at(day, judged(n, i < wrong ? "yes" : "no")));
    }
    for (let i = 0; i < 5; i++) {
      const n = 8_100 + i;
      events.push(at(2, derived(n)), at(2, decided(n, "yes")), at(2, judged(n, "no")));
    }
    return events;
  };

  it("counts the stub's error only: 3 in 60 fires", () => {
    const result = alarm(stubPack, stubHistory(3), { kind: kindA, asOf: 5 });
    expect(windowOf(result, 5)).toMatchObject({ judged: 60, countedErrors: 3, fires: true });
    expect(result.fired?.windowDays).toBe(5);
  });

  it("2 in 60 does not fire", () => {
    const result = alarm(stubPack, stubHistory(2), { kind: kindA, asOf: 5 });
    expect(windowOf(result, 5)).toMatchObject({ judged: 60, countedErrors: 2, fires: false });
    expect(result).not.toHaveProperty("fired");
  });
});

describe("one-look false-alarm chance (risk check)", () => {
  it("is 2.2%, 3.3% and 3.5% at the smallest firing count for 60, 120 and 240 judged", () => {
    const rows = [
      [3, 60],
      [4, 120],
      [6, 240],
    ] as const;
    const printed = rows.map(([wrong, judged]) => {
      const { chance, fires } = windowFires(wrong, judged);
      expect(fires).toBe(true);
      expect(windowFires(wrong - 1, judged).fires).toBe(false);
      return `${(chance * 100).toFixed(1)}%`;
    });
    console.info(`one-look false-alarm chance at 60, 120, 240 judged: ${printed.join(", ")}`);
    expect(printed).toStrictEqual(["2.2%", "3.3%", "3.5%"]);
  });

  it("does not fire with nothing judged", () => {
    expect(windowFires(0, 0)).toStrictEqual({ chance: 1, fires: false });
  });
});

describe("alarm source (REQ-400)", () => {
  const rules = resolve(import.meta.dirname, "../../src/rules");
  const read = (name: string) => readFileSync(resolve(rules, name), "utf8");
  /** The code of a file, without its comments. */
  const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  const ownArithmetic = (text: string) => /\bMath\./.test(code(text)) || code(text).includes("**");

  it("takes every tail from ./stats.js and does no arithmetic of its own", () => {
    expect(read("alarm.ts")).toMatch(/import \{[^}]*\bbinomialAtLeast\b[^}]*\} from "\.\/stats\.js"/);
    expect(ownArithmetic(read("alarm.ts"))).toBe(false);
    expect(ownArithmetic(read("ladder.ts"))).toBe(false);
  });

  it("control: the same scan finds Math. in stats.ts", () => {
    expect(ownArithmetic(read("stats.ts"))).toBe(true);
  });
});

describe("alarm as of a working day (INV-15)", () => {
  it("ignores a verdict after asOf", () => {
    const events = [signed(0), ...days(1, 5, { 1: 2 }), ...judgedJob(9_100, 6, true)];
    expect(windowOf(alarm(twoOutcomes, events, { kind: kindA, asOf: 5 }), 5).countedErrors).toBe(2);
  });

  it("ignores a golden draw or a re-issue by the teacher after asOf in its own pass", () => {
    const wrongJob = next; // the first job `days` builds below is a counted error
    const base = [signed(0), ...days(1, 5, { 1: 3 })];
    const drawn = at(6, { _tag: "QueueDrawn", items: [{ jobId: job(wrongJob), stratum: "golden" }], excess: 0 });
    const reissued = issued(6, wrongJob, "up", teacher);
    for (const late of [drawn, reissued]) {
      const events = [...base, late];
      expect(windowOf(alarm(twoOutcomes, events, { kind: kindA, asOf: 5 }), 10).countedErrors).toBe(3);
      expect(windowOf(alarm(twoOutcomes, events, { kind: kindA, asOf: 6 }), 10).countedErrors).toBe(2);
    }
  });

  it("ignores a promotion after asOf", () => {
    const events = [...days(1, 5, { 1: 3 }), signed(6)];
    expect(alarm(twoOutcomes, events, { kind: kindA, asOf: 5 }).windows.every((w) => w.judged === 0)).toBe(true);
  });
});

describe("alarm arguments (INV-14)", () => {
  const events = [signed(0), ...judgedJob(9_200, 1, false)];

  it("throws a RangeError for asOf or a working day outside the domain", () => {
    expect(() => alarm(twoOutcomes, events, { kind: kindA, asOf: -1 })).toThrow(RangeError);
    expect(() => alarm(twoOutcomes, events, { kind: kindA, asOf: 2.5 })).toThrow(RangeError);
    expect(() => alarm(twoOutcomes, [...events, verdict(1.5, 9_200, "up")], { kind: kindA, asOf: 5 })).toThrow(
      RangeError,
    );
  });

  it("throws a RangeError for a malformed set", () => {
    const malformed: OutcomeSet<string> = { outcomes: ["up", "down"], countedError: { issued: "up", judged: "up" } };
    expect(() => alarm(malformed, events, { kind: kindA, asOf: 5 })).toThrow(RangeError);
    const outside: OutcomeSet<string> = { outcomes: ["up", "down"], countedError: { issued: "up", judged: "side" } };
    expect(() => alarm(outside, events, { kind: kindA, asOf: 5 })).toThrow(RangeError);
  });

  it("throws a RangeError for a decision without a tagged by, or a malformed queue draw", () => {
    const untagged = [signed(0), kindOf(1, 9_201), at(1, { _tag: "DecisionIssued", jobId: job(9_201), outcome: "up" })];
    expect(() => alarm(twoOutcomes, untagged, { kind: kindA, asOf: 5 })).toThrow(RangeError);
    expect(() => alarm(twoOutcomes, [at(1, { _tag: "QueueDrawn", items: "none" })], { kind: kindA, asOf: 5 })).toThrow(
      RangeError,
    );
  });

  it("throws a RangeError from windowFires for counts outside the domain", () => {
    expect(() => windowFires(-1, 5)).toThrow(RangeError);
    expect(() => windowFires(6, 5)).toThrow(RangeError);
    expect(() => windowFires(1.5, 5)).toThrow(RangeError);
  });
});
