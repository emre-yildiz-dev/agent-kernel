/**
 * The grouping of the energy projection's read side (story 30, REQ-175, INV-9), over hand-built rows: a run decision
 * and a rule decision, two price lists, an all-unpriced row, decisions without energy, a handed-off job, an open job
 * received before the range, a job decided before the range whose replay falls in it, and human minutes.
 */
import { describe, expect, it } from "@effect/vitest";
import { CallId, JobId, PriceListVersionId, RunId } from "@kernel/domain/ids";
import { Kind, type Level, type Purpose } from "@kernel/domain/vocabulary";
import { humanMinutesOf } from "@kernel/kernel/outbox/energy";
import { energyRowsOf, type JobRow } from "@kernel/kernel/record/energy";

const uuid = (prefix: string, n: number) => `01937a00-0000-7000-8${prefix}-${n.toString(16).padStart(12, "0")}`;
const job = (n: number) => JobId.make(uuid("001", n));
const PRICES_1 = PriceListVersionId.make(uuid("002", 1));
const PRICES_2 = PriceListVersionId.make(uuid("002", 2));
const KIND = Kind.make("special/r1");

let calls = 0;

const row = (workingDay: number, jobId: JobId | null, event: { readonly _tag: string }): JobRow => ({
  workingDay,
  jobId,
  event,
});

interface CallOptions {
  readonly purpose?: Purpose;
  readonly day?: number;
  readonly prices?: PriceListVersionId;
  /** No cost: a call without a provider report. */
  readonly unpriced?: boolean;
  /** The day of its `ModelCallMetered` row, when not the start day. */
  readonly meteredDay?: number;
  /** Started and never metered. */
  readonly neverMetered?: boolean;
}

/** A call of `jobId` metered with `microUsd`, as two rows. */
const call = (jobId: JobId, microUsd: number, options: CallOptions = {}): Array<JobRow> => {
  const callId = CallId.make(uuid("003", ++calls));
  const purpose = options.purpose ?? "live";
  const day = options.day ?? 3;
  const rows = [
    row(day, jobId, {
      _tag: "ModelCallStarted",
      callId,
      subject: { _tag: "Job", jobId },
      step: "decide/student",
      purpose,
      model: { provider: "scripted", modelId: "scripted-model" },
      scoring: false,
    } as { readonly _tag: string }),
    row(options.meteredDay ?? day, jobId, {
      _tag: "ModelCallMetered",
      callId,
      purpose,
      ...(options.unpriced === true
        ? {}
        : { cost: { microUsd, label: "converted", priceListVersionId: options.prices ?? PRICES_1 } }),
      providerReported: options.unpriced !== true,
    } as { readonly _tag: string }),
  ];
  return options.neverMetered === true ? rows.slice(0, 1) : rows;
};

const received = (jobId: JobId, day = 3) => row(day, jobId, { _tag: "JobReceived", jobId } as { _tag: string });
const kindOf = (jobId: JobId, day = 3) =>
  row(day, jobId, { _tag: "KindDerived", jobId, kind: KIND } as { _tag: string });
const levelChosen = (jobId: JobId, level: Level, day = 3) =>
  row(day, jobId, { _tag: "LevelChosen", jobId, level } as { _tag: string });
const byRun = (jobId: JobId, level: Level, day = 3) =>
  row(day, jobId, {
    _tag: "DecisionIssued",
    jobId,
    outcome: "yes",
    reason: "Fine.",
    provisional: true,
    by: { _tag: "Run", runId: RunId.make(uuid("004", ++calls)), level },
  } as { _tag: string });
const byRule = (jobId: JobId, day = 3) =>
  row(day, jobId, {
    _tag: "DecisionIssued",
    jobId,
    outcome: "no",
    reason: "Duplicate.",
    provisional: true,
    by: { _tag: "Rule", rule: "duplicate" },
  } as { _tag: string });
const handedOff = (jobId: JobId, day = 3) =>
  row(day, jobId, { _tag: "HandedOff", jobId, trigger: { _tag: "CallFailed" } } as { _tag: string });
const verdict = (jobId: JobId, day = 3) => row(day, jobId, { _tag: "VerdictReceived", jobId } as { _tag: string });

describe("energyRowsOf (story 30)", () => {
  it("keys a run decision by day, kind, level and purpose; live, shadow and replay rows", () => {
    const j = job(1);
    const replayed = job(2);
    const rows = [
      received(j),
      kindOf(j),
      levelChosen(j, "teacher"),
      ...call(j, 100),
      ...call(j, 40, { purpose: "shadow" }),
      byRun(j, "teacher"),
      // A replay of an earlier job of the same kind, on the same day: its energy is shared by j's decision.
      received(replayed, 1),
      kindOf(replayed, 1),
      ...call(replayed, 30, { purpose: "replay", day: 3 }),
    ];
    const out = energyRowsOf(rows, 3, 3);
    expect(out.perDecision).toEqual([
      {
        workingDay: 3,
        kind: KIND,
        level: "teacher",
        purpose: "live",
        decisions: { value: 1, label: "counted" },
        energy: { microUsd: 100, label: "converted", priceListVersionId: PRICES_1 },
      },
      {
        workingDay: 3,
        kind: KIND,
        level: "teacher",
        purpose: "shadow",
        decisions: { value: 1, label: "counted" },
        energy: { microUsd: 40, label: "converted", priceListVersionId: PRICES_1 },
      },
      {
        workingDay: 3,
        kind: KIND,
        level: "teacher",
        purpose: "replay",
        decisions: { value: 1, label: "counted" },
        energy: { microUsd: 30, label: "converted", priceListVersionId: PRICES_1 },
      },
    ]);
    expect(out.unallocatedReplay).toEqual([]);
    expect(out.unpricedCalls).toEqual({ value: 0, label: "counted" });
  });

  it("a rule decision's row has no level; with no LevelChosen the run's own level is used", () => {
    const rule = job(10);
    const run = job(11);
    const rows = [
      received(rule),
      ...call(rule, 5),
      byRule(rule),
      received(run),
      ...call(run, 7),
      byRun(run, "student"),
    ];
    const out = energyRowsOf(rows, 3, 3);
    expect(out.perDecision.map((r) => [r.level, r.energy.microUsd])).toEqual([
      [undefined, 5],
      ["student", 7],
    ]);
    expect("level" in (out.perDecision[0] ?? {})).toBe(false);
  });

  it("a sum over two price lists names the first and lists both", () => {
    const a = job(20);
    const b = job(21);
    const rows = [
      received(a),
      ...call(a, 10, { prices: PRICES_1 }),
      byRun(a, "student"),
      received(b),
      ...call(b, 20, { prices: PRICES_2 }),
      byRun(b, "student"),
    ];
    const [only] = energyRowsOf(rows, 3, 3).perDecision;
    expect(only?.decisions.value).toBe(2);
    expect(only?.energy).toEqual({ microUsd: 30, label: "converted", priceListVersionId: PRICES_1 });
    expect(only?.priceListVersionIds).toEqual([PRICES_1, PRICES_2]);
  });

  it("an all-unpriced row is not emitted; its calls are counted beside the sums, its decision without energy", () => {
    const j = job(30);
    const rows = [
      received(j),
      kindOf(j),
      ...call(j, 0, { unpriced: true }),
      ...call(j, 0, { unpriced: true }),
      byRun(j, "student"),
    ];
    const out = energyRowsOf(rows, 3, 3);
    expect(out.perDecision).toEqual([]);
    expect(out.unpricedCalls).toEqual({ value: 2, label: "counted" });
    expect(out.decisionsWithoutEnergy).toEqual([
      { workingDay: 3, kind: KIND, level: "student", decisions: { value: 1, label: "counted" } },
    ]);
  });

  it("a rule decision with no call at all (a duplicate) is counted without energy, with no level", () => {
    const j = job(31);
    const out = energyRowsOf([received(j), byRule(j)], 3, 3);
    expect(out.perDecision).toEqual([]);
    expect(out.decisionsWithoutEnergy).toEqual([{ workingDay: 3, decisions: { value: 1, label: "counted" } }]);
    expect(out.unpricedCalls.value).toBe(0);
  });

  it("in one group, a priced decision counts under live and an unpriced one without energy: each once", () => {
    const priced = job(32);
    const unpriced = job(33);
    const rows = [
      received(priced),
      kindOf(priced),
      ...call(priced, 11),
      byRun(priced, "student"),
      received(unpriced),
      kindOf(unpriced),
      ...call(unpriced, 0, { unpriced: true }),
      byRun(unpriced, "student"),
    ];
    const out = energyRowsOf(rows, 3, 3);
    expect(out.perDecision).toEqual([
      {
        workingDay: 3,
        kind: KIND,
        level: "student",
        purpose: "live",
        decisions: { value: 1, label: "counted" },
        energy: { microUsd: 11, label: "converted", priceListVersionId: PRICES_1 },
      },
    ]);
    expect(out.decisionsWithoutEnergy).toEqual([
      { workingDay: 3, kind: KIND, level: "student", decisions: { value: 1, label: "counted" } },
    ]);
    expect(out.unpricedCalls.value).toBe(1);
  });

  it("a handed-off job's energy is in withoutDecision, keyed by its hand-off day", () => {
    const j = job(40);
    const rows = [
      received(j, 3),
      kindOf(j, 3),
      ...call(j, 12, { day: 3 }),
      ...call(j, 1, { day: 4, unpriced: true }),
      handedOff(j, 4),
    ];
    const out = energyRowsOf(rows, 4, 4);
    expect(out.perDecision).toEqual([]);
    expect(out.withoutDecision).toEqual([
      {
        workingDay: 4,
        kind: KIND,
        purpose: "live",
        jobs: { value: 1, label: "counted" },
        energy: { microUsd: 12, label: "converted", priceListVersionId: PRICES_1 },
      },
    ]);
    expect(out.unpricedCalls.value).toBe(1);
    // As of day 3 the job is still open: keyed by its latest event as of day 3, without the later hand-off.
    expect(energyRowsOf(rows, 3, 3).withoutDecision.map((r) => [r.workingDay, r.energy.microUsd])).toEqual([[3, 12]]);
    // Day 5 holds none of its events.
    expect(energyRowsOf(rows, 5, 5).withoutDecision).toEqual([]);
  });

  it("an open job received before the range: its calls in the range are keyed by its latest event day", () => {
    const j = job(45);
    const rows = [
      received(j, 2),
      kindOf(j, 2),
      ...call(j, 6, { day: 2 }),
      ...call(j, 8, { day: 3 }),
      ...call(j, 4, { day: 5 }),
    ];
    // As of day 3 its latest event is on day 3: shown in the range, with its energy as of day 3.
    expect(energyRowsOf(rows, 3, 3).withoutDecision).toEqual([
      {
        workingDay: 3,
        kind: KIND,
        purpose: "live",
        jobs: { value: 1, label: "counted" },
        energy: { microUsd: 14, label: "converted", priceListVersionId: PRICES_1 },
      },
    ]);
    // As of day 4 still on day 3: a range of day 4 alone does not show it.
    expect(energyRowsOf(rows, 4, 4).withoutDecision).toEqual([]);
    // As of day 5 it moves to day 5, with every call so far.
    expect(energyRowsOf(rows, 5, 5).withoutDecision.map((r) => [r.workingDay, r.energy.microUsd])).toEqual([[5, 18]]);
  });

  it("a job decided before the range: its row is dropped, its replay in the range is unallocated", () => {
    const old = job(50);
    const rows = [
      received(old, 1),
      kindOf(old, 1),
      ...call(old, 9, { day: 1 }),
      byRun(old, "student", 1),
      ...call(old, 25, { purpose: "replay", day: 3 }),
      ...call(old, 0, { purpose: "replay", day: 3, unpriced: true }),
      ...call(old, 0, { purpose: "replay", day: 2, unpriced: true }),
    ];
    const out = energyRowsOf(rows, 3, 3);
    expect(out.perDecision).toEqual([]);
    expect(out.unallocatedReplay).toEqual([
      { workingDay: 3, kind: KIND, energy: { microUsd: 25, label: "converted", priceListVersionId: PRICES_1 } },
    ]);
    // Only the unpriced replay call started in the range.
    expect(out.unpricedCalls.value).toBe(1);
    // Rows after toDay are ignored.
    expect(energyRowsOf(rows, 1, 1).perDecision.map((r) => r.energy.microUsd)).toEqual([9]);
    expect(energyRowsOf(rows, 1, 1).unallocatedReplay).toEqual([]);
  });

  it("a replay call across a day boundary falls on its meter day, priced or not; never metered, on its start day", () => {
    const old = job(55);
    const rows = [
      received(old, 1),
      kindOf(old, 1),
      ...call(old, 9, { day: 1 }),
      byRun(old, "student", 1),
      ...call(old, 25, { purpose: "replay", day: 2, meteredDay: 3 }),
      ...call(old, 0, { purpose: "replay", day: 2, meteredDay: 3, unpriced: true }),
      ...call(old, 0, { purpose: "replay", day: 2, neverMetered: true }),
    ];
    // As of day 3: the priced and the unpriced metered call both fall on day 3; the never-metered one on day 2.
    const day3 = energyRowsOf(rows, 3, 3);
    expect(day3.unallocatedReplay.map((r) => [r.workingDay, r.energy.microUsd])).toEqual([[3, 25]]);
    expect(day3.unpricedCalls.value).toBe(1);
    expect(energyRowsOf(rows, 2, 3).unpricedCalls.value).toBe(2);
    // As of day 2 (a snapshot) no meter row exists yet: all three are unmetered, on their start day.
    const day2 = energyRowsOf(rows, 2, 2);
    expect(day2.unallocatedReplay).toEqual([]);
    expect(day2.unpricedCalls.value).toBe(3);
  });

  it("human minutes: two per verdict of the day, estimated", () => {
    const rows = [verdict(job(60), 3), verdict(job(61), 3), verdict(job(62), 4), verdict(job(63), 5)];
    expect(humanMinutesOf(rows, 3, 4)).toEqual([
      { workingDay: 3, minutes: { value: 4, label: "estimated" } },
      { workingDay: 4, minutes: { value: 2, label: "estimated" } },
    ]);
  });
});
