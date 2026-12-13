import { describe, expect, it } from "@effect/vitest";
import type { decisionReversedOf, verdictReceivedOf } from "@kernel/domain/events/verdicts";
import type { decisionIssuedOf, KindDerived } from "@kernel/domain/events/walk";
import { JobId, UserId } from "@kernel/domain/ids";
import { Kind } from "@kernel/domain/vocabulary";
import { judgedPool, type RecordedEvent } from "@kernel/kernel/rules/judgedPool";
import type { OutcomeSet } from "@kernel/kernel/rules/outcome";
import { stubPack } from "@kernel/test-utils/stubPack";

// A neutral two-outcome set, local to this test: the counted error is "up" issued, "down" judged.
const twoOutcomes: OutcomeSet<"up" | "down"> = {
  outcomes: ["up", "down"],
  countedError: { issued: "up", judged: "down" },
};

const job = (n: number): JobId => JobId.make(`0190a5c0-0000-7000-8000-${n.toString().padStart(12, "0")}`);
const judge = UserId.make("0190a5c0-0000-7000-8000-ffffffffffff");
const kindA = Kind.make("kind-a");
const kindB = Kind.make("kind-b");

const at = <E extends { readonly _tag: string }>(workingDay: number, event: E): RecordedEvent => ({
  workingDay,
  event,
});
const kindOf = (day: number, n: number, kind?: Kind) =>
  at(day, kind === undefined ? { _tag: "KindDerived", jobId: job(n) } : { _tag: "KindDerived", jobId: job(n), kind });
const issued = (day: number, n: number, outcome: string) => at(day, { _tag: "DecisionIssued", jobId: job(n), outcome });
const verdict = (day: number, n: number, value: string) =>
  at(day, { _tag: "VerdictReceived", jobId: job(n), verdict: value });

/** A job of `kind` issued "up" on `day` and judged `value` on `judgedDay`. */
const judgedJob = (n: number, judgedDay: number, value = "up", kind = kindA, day = judgedDay) => [
  kindOf(day, n, kind),
  issued(day, n, "up"),
  verdict(judgedDay, n, value),
];

describe("judgedPool (REQ-172)", () => {
  it("keeps only the jobs judged inside the window", () => {
    const events = [...judgedJob(1, 1), ...judgedJob(2, 200)];
    const pool = judgedPool(twoOutcomes, events, { kind: kindA, windowDays: 126, asOf: 210 });
    expect(pool.map((e) => e.jobId)).toStrictEqual([job(2)]);
  });

  it("treats the window as (asOf − window, asOf]", () => {
    const asOf = 300;
    const events = [
      ...judgedJob(1, asOf - 126, "up", kindA, 1),
      ...judgedJob(2, asOf - 125, "up", kindA, 1),
      ...judgedJob(3, asOf, "up", kindA, 1),
      ...judgedJob(4, asOf + 1, "up", kindA, 1),
    ];
    const pool = judgedPool(twoOutcomes, events, { kind: kindA, windowDays: 126, asOf });
    expect(pool.map((e) => [e.jobId, e.judgedDay])).toStrictEqual([
      [job(3), asOf],
      [job(2), asOf - 125],
    ]);
  });

  it("leaves out jobs of another kind, without a kind, and without a verdict", () => {
    const events = [
      ...judgedJob(1, 10, "up", kindB),
      kindOf(10, 2),
      issued(10, 2, "up"),
      verdict(11, 2, "up"),
      kindOf(10, 3, kindA),
      issued(10, 3, "up"),
      ...judgedJob(4, 12),
    ];
    const pool = judgedPool(twoOutcomes, events, { kind: kindA, windowDays: 126, asOf: 20 });
    expect(pool.map((e) => e.jobId)).toStrictEqual([job(4)]);
  });

  it("keeps one entry per job, with its latest verdict and that verdict's day", () => {
    const events = [...judgedJob(1, 10, "up"), verdict(15, 1, "down")];
    const pool = judgedPool(twoOutcomes, events, { kind: kindA, windowDays: 126, asOf: 20 });
    expect(pool).toStrictEqual([
      {
        jobId: job(1),
        verdict: "down",
        judgedDay: 15,
        issued: "up",
        outcome: { _tag: "Reversed", issued: "up", judged: "down", counted: true },
      },
    ]);
  });

  it("ignores a later verdict after asOf and keeps the earlier one", () => {
    const events = [...judgedJob(1, 10, "up"), verdict(25, 1, "down")];
    const pool = judgedPool(twoOutcomes, events, { kind: kindA, windowDays: 126, asOf: 20 });
    expect(pool).toStrictEqual([
      { jobId: job(1), verdict: "up", judgedDay: 10, issued: "up", outcome: { _tag: "Agree", outcome: "up" } },
    ]);
  });

  it("leaves out a job whose kind is derived only after asOf", () => {
    const events = [issued(5, 1, "up"), verdict(6, 1, "up"), kindOf(30, 1, kindA)];
    expect(judgedPool(twoOutcomes, events, { kind: kindA, windowDays: 126, asOf: 20 })).toStrictEqual([]);
  });

  it("takes the last KindDerived that names a kind, and the last issued decision", () => {
    const events = [
      kindOf(1, 1, kindB),
      issued(1, 1, "down"),
      kindOf(2, 1, kindA),
      kindOf(3, 1),
      issued(3, 1, "up"),
      verdict(4, 1, "up"),
    ];
    const pool = judgedPool(twoOutcomes, events, { kind: kindA, windowDays: 126, asOf: 10 });
    expect(pool).toStrictEqual([
      { jobId: job(1), verdict: "up", judgedDay: 4, issued: "up", outcome: { _tag: "Agree", outcome: "up" } },
    ]);
  });

  it("keeps a job judged without an issued decision, with issued and outcome absent", () => {
    const events = [kindOf(1, 1, kindA), verdict(2, 1, "down")];
    const pool = judgedPool(twoOutcomes, events, { kind: kindA, windowDays: 126, asOf: 10 });
    expect(pool).toStrictEqual([{ jobId: job(1), verdict: "down", judgedDay: 2 }]);
    expect(pool[0]).not.toHaveProperty("issued");
    expect(pool[0]).not.toHaveProperty("outcome");
  });

  it("orders by judged day, newest first, and on one day by record position, newest first", () => {
    const events = [
      kindOf(1, 1, kindA),
      kindOf(1, 2, kindA),
      kindOf(1, 3, kindA),
      kindOf(1, 4, kindA),
      verdict(5, 2, "up"),
      verdict(7, 1, "up"),
      verdict(7, 4, "up"),
      verdict(6, 3, "up"),
    ];
    const pool = judgedPool(twoOutcomes, events, { kind: kindA, windowDays: 126, asOf: 10 });
    expect(pool.map((e) => e.jobId)).toStrictEqual([job(4), job(1), job(3), job(2)]);
  });

  it("throws a RangeError for a verdict or an issued outcome outside the set", () => {
    const loose: OutcomeSet<string> = twoOutcomes;
    expect(() => judgedPool(loose, judgedJob(1, 5, "maybe"), { kind: kindA, windowDays: 126, asOf: 10 })).toThrow(
      RangeError,
    );
    expect(() =>
      judgedPool(loose, [kindOf(1, 1, kindA), issued(1, 1, "maybe"), verdict(2, 1, "up")], {
        kind: kindA,
        windowDays: 126,
        asOf: 10,
      }),
    ).toThrow(RangeError);
  });

  it("throws a RangeError for a window, asOf or working day outside the domain", () => {
    const events = judgedJob(1, 5);
    expect(() => judgedPool(twoOutcomes, events, { kind: kindA, windowDays: 0, asOf: 10 })).toThrow(RangeError);
    expect(() => judgedPool(twoOutcomes, events, { kind: kindA, windowDays: 1.5, asOf: 10 })).toThrow(RangeError);
    expect(() => judgedPool(twoOutcomes, events, { kind: kindA, windowDays: 126, asOf: -1 })).toThrow(RangeError);
    expect(() => judgedPool(twoOutcomes, events, { kind: kindA, windowDays: 126, asOf: 2.5 })).toThrow(RangeError);
    expect(() => judgedPool(twoOutcomes, [verdict(1.5, 1, "up")], { kind: kindA, windowDays: 126, asOf: 10 })).toThrow(
      RangeError,
    );
  });
});

describe("judgedPool with the stub pack (REQ-383)", () => {
  // Events typed from the domain's own Schemas, so a record's events are assignable to RecordedEvent.
  type Issued = ReturnType<typeof decisionIssuedOf<typeof stubPack>>["Type"];
  const derived = (n: number): KindDerived => ({ _tag: "KindDerived", jobId: job(n), kind: kindA, basis: { x: "y" } });
  const decided = (n: number, outcome: "yes" | "no"): Issued => ({
    _tag: "DecisionIssued",
    jobId: job(n),
    outcome,
    reason: "a reason",
    provisional: true,
    by: { _tag: "Rule", rule: "a-rule" },
  });
  const judged = (n: number, value: "yes" | "no"): ReturnType<typeof verdictReceivedOf<typeof stubPack>>["Type"] => ({
    _tag: "VerdictReceived",
    jobId: job(n),
    judge,
    verdict: value,
    form: { note: "" },
  });
  const reversed = (n: number): ReturnType<typeof decisionReversedOf<typeof stubPack>>["Type"] => ({
    _tag: "DecisionReversed",
    jobId: job(n),
    issued: "no",
    judged: "yes",
  });

  it("counts the stub's error on its pool entries and not the opposite reversal", () => {
    const events: ReadonlyArray<RecordedEvent> = [
      at(1, derived(1)),
      at(1, decided(1, "no")),
      at(1, derived(2)),
      at(1, decided(2, "yes")),
      at(2, judged(1, "yes")),
      at(2, reversed(1)),
      at(3, judged(2, "no")),
    ];
    const pool = judgedPool(stubPack, events, { kind: kindA, windowDays: 126, asOf: 5 });
    expect(pool).toStrictEqual([
      {
        jobId: job(2),
        verdict: "no",
        judgedDay: 3,
        issued: "yes",
        outcome: { _tag: "Reversed", issued: "yes", judged: "no", counted: false },
      },
      {
        jobId: job(1),
        verdict: "yes",
        judgedDay: 2,
        issued: "no",
        outcome: { _tag: "Reversed", issued: "no", judged: "yes", counted: true },
      },
    ]);
  });
});
