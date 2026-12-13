import { describe, expect, it } from "@effect/vitest";
import type { ModelCallFailed, ModelCallMetered, ModelCallStarted } from "@kernel/domain/events/runs";
import type { KindDerived } from "@kernel/domain/events/walk";
import { CallId, DistillationId, JobId, PriceListVersionId, RunId } from "@kernel/domain/ids";
import type { TrustLabel } from "@kernel/domain/numbers";
import { Kind, type Purpose } from "@kernel/domain/vocabulary";
import { energy, energyOfJobs, type RecordRow } from "@kernel/kernel/rules/energy";

// ── Fixtures ─────────────────────────────────────────────────────────

const uuid = (prefix: string, n: number) => `01937a00-0000-7000-8${prefix}-${n.toString(16).padStart(12, "0")}`;
const job = (n: number) => JobId.make(uuid("001", n));
const PRICES_1 = PriceListVersionId.make(uuid("002", 1));
const PRICES_2 = PriceListVersionId.make(uuid("002", 2));
const KIND_A = Kind.make("kind-a");
const KIND_B = Kind.make("kind-b");

let calls = 0;
const nextCall = () => CallId.make(uuid("003", ++calls));

const row = (workingDay: number, event: { readonly _tag: string }): RecordRow => ({ workingDay, event });

interface CallOptions {
  readonly purpose: Purpose;
  readonly day?: number;
  readonly meteredOn?: number;
  readonly label?: TrustLabel;
  readonly prices?: PriceListVersionId;
  readonly scoring?: boolean;
  readonly subject?: ModelCallStarted["subject"];
  readonly providerReported?: boolean;
}

/** A call on `jobId` metered with `microUsd`: a started row and a metered row. */
const call = (jobId: JobId, microUsd: number, options: CallOptions): Array<RecordRow> => {
  const callId = nextCall();
  const day = options.day ?? 3;
  const scoring = options.scoring ?? false;
  const started: ModelCallStarted = {
    _tag: "ModelCallStarted",
    callId,
    subject: options.subject ?? { _tag: "Job", jobId },
    ...(scoring ? {} : { runId: RunId.make(uuid("004", calls)) }),
    step: "decide/student",
    purpose: options.purpose,
    model: { provider: "scripted", modelId: "scripted-model" },
    scoring,
  };
  const metered: ModelCallMetered = {
    _tag: "ModelCallMetered",
    callId,
    purpose: options.purpose,
    cost: { microUsd, label: options.label ?? "converted", priceListVersionId: options.prices ?? PRICES_1 },
    providerReported: options.providerReported ?? true,
  };
  return [row(day, started), row(options.meteredOn ?? day, metered)];
};

const startedOnly = (jobId: JobId, purpose: Purpose, day = 3): { callId: CallId; row: RecordRow } => {
  const callId = nextCall();
  const started: ModelCallStarted = {
    _tag: "ModelCallStarted",
    callId,
    subject: { _tag: "Job", jobId },
    step: "intake",
    purpose,
    model: { provider: "scripted", modelId: "scripted-model" },
    scoring: true,
  };
  return { callId, row: row(day, started) };
};

const kindOf = (jobId: JobId, kind: Kind | undefined, day = 1): RecordRow => {
  const event: KindDerived = { _tag: "KindDerived", jobId, ...(kind === undefined ? {} : { kind }), basis: {} };
  return row(day, event);
};

/** The fields of `DecisionIssued` the rule reads; a pack's decision event carries more. */
const decision = (jobId: JobId, day: number): RecordRow => {
  const event = { _tag: "DecisionIssued", jobId } as const;
  return row(day, event);
};

// ── REQ-149 ──────────────────────────────────────────────────────────

describe("energy: live and shadow calls (REQ-149)", () => {
  it("sums the job's live and shadow calls and leaves its replay calls out", () => {
    const j = job(1);
    const rows = [
      kindOf(j, KIND_A),
      ...call(j, 40, { purpose: "live" }),
      ...call(j, 10, { purpose: "live", scoring: true }),
      ...call(j, 30, { purpose: "shadow" }),
      ...call(j, 1000, { purpose: "replay", day: 5 }),
    ];
    const result = energy(rows, j, 10);
    expect(result.live.microUsd).toBe(50);
    expect(result.shadow.microUsd).toBe(30);
    expect(result.replayShare.microUsd).toBe(0);
    expect(result.total.microUsd).toBe(80);
  });

  it("ignores question calls and calls whose subject is not a job", () => {
    const j = job(2);
    const rows = [
      ...call(j, 40, { purpose: "live" }),
      ...call(j, 7, { purpose: "question" }),
      ...call(j, 9, {
        purpose: "live",
        subject: { _tag: "Distillation", distillationId: DistillationId.make(uuid("005", 1)) },
      }),
    ];
    expect(energy(rows, j, 10).total.microUsd).toBe(40);
  });

  it("gives a job the record does not show no energy, counted", () => {
    const result = energy([], job(3), 10);
    expect(result.total).toEqual({ microUsd: 0, label: "counted", priceListVersionIds: [] });
    expect(result.unpricedCalls).toEqual({ value: 0, label: "counted" });
  });
});

// ── REQ-150 ──────────────────────────────────────────────────────────

describe("energy: replay share (REQ-150)", () => {
  it("divides a day's replay energy for a kind equally over that day's decisions of the kind", () => {
    const replayed = job(10);
    const decided = [job(11), job(12), job(13), job(14)];
    const rows = [
      kindOf(replayed, KIND_A),
      ...decided.map((j) => kindOf(j, KIND_A)),
      ...decided.flatMap((j) => call(j, 5, { purpose: "live" })),
      ...call(replayed, 60, { purpose: "replay" }),
      ...call(replayed, 40, { purpose: "replay" }),
      ...decided.map((j) => decision(j, 3)),
    ];
    const { jobs, unallocatedReplay } = energyOfJobs(rows, 10);
    for (const j of decided) {
      expect(jobs.get(j)?.replayShare.microUsd).toBe(25);
      expect(jobs.get(j)?.total.microUsd).toBe(30);
    }
    expect(unallocatedReplay).toEqual([]);
  });

  it("gives the remainder to the first decisions in append order, so the shares sum exactly", () => {
    const replayed = job(20);
    const decided = [job(21), job(22), job(23)];
    const rows = [
      kindOf(replayed, KIND_A),
      ...decided.map((j) => kindOf(j, KIND_A)),
      ...call(replayed, 100, { purpose: "replay" }),
      ...decided.map((j) => decision(j, 3)),
    ];
    const { jobs } = energyOfJobs(rows, 10);
    const shares = decided.map((j) => jobs.get(j)?.replayShare.microUsd);
    expect(shares).toEqual([34, 33, 33]);
  });

  it("returns replay energy that meets no decision of its kind that day as unallocated", () => {
    const replayed = job(30);
    const rows = [kindOf(replayed, KIND_B), ...call(replayed, 50, { purpose: "replay", day: 4 })];
    const { jobs, unallocatedReplay } = energyOfJobs(rows, 10);
    expect(jobs.size).toBe(0);
    expect(unallocatedReplay).toEqual([
      { workingDay: 4, kind: KIND_B, energy: { microUsd: 50, label: "converted", priceListVersionIds: [PRICES_1] } },
    ]);
  });

  it("gives no share to a decision of another kind or another day", () => {
    const replayed = job(40);
    const sameDayOtherKind = job(41);
    const otherDaySameKind = job(42);
    const rows = [
      kindOf(replayed, KIND_B),
      kindOf(sameDayOtherKind, KIND_A),
      kindOf(otherDaySameKind, KIND_B),
      ...call(replayed, 70, { purpose: "replay", day: 3 }),
      decision(sameDayOtherKind, 3),
      decision(otherDaySameKind, 4),
    ];
    const { jobs, unallocatedReplay } = energyOfJobs(rows, 10);
    expect(jobs.get(sameDayOtherKind)?.replayShare.microUsd).toBe(0);
    expect(jobs.get(otherDaySameKind)?.replayShare.microUsd).toBe(0);
    expect(unallocatedReplay).toHaveLength(1);
  });

  it("puts a replay call on the day it was metered", () => {
    const replayed = job(50);
    const decidedJob = job(51);
    const rows = [
      kindOf(replayed, KIND_A),
      kindOf(decidedJob, KIND_A),
      ...call(replayed, 12, { purpose: "replay", day: 3, meteredOn: 4 }),
      decision(decidedJob, 4),
    ];
    expect(energy(rows, decidedJob, 10).replayShare.microUsd).toBe(12);
  });

  it("reads a job's kind from its first KindDerived", () => {
    const replayed = job(60);
    const decidedJob = job(61);
    const rows = [
      kindOf(replayed, KIND_A, 1),
      kindOf(replayed, KIND_B, 2),
      kindOf(decidedJob, KIND_A),
      ...call(replayed, 8, { purpose: "replay" }),
      decision(decidedJob, 3),
    ];
    expect(energy(rows, decidedJob, 10).replayShare.microUsd).toBe(8);
  });

  it("skips a KindDerived without a kind, so a later one that names a kind sets it", () => {
    const decidedJob = job(62);
    const replayed = job(63);
    const rows = [
      kindOf(decidedJob, undefined, 1),
      kindOf(decidedJob, KIND_A, 2),
      kindOf(replayed, KIND_A),
      ...call(replayed, 6, { purpose: "replay" }),
      decision(decidedJob, 3),
    ];
    expect(energy(rows, decidedJob, 10).replayShare.microUsd).toBe(6);
  });

  it("leaves replay of a job with no kind unallocated and gives a decision with no kind no share", () => {
    const replayed = job(70);
    const decidedJob = job(71);
    const rows = [
      kindOf(replayed, undefined),
      kindOf(decidedJob, undefined),
      ...call(replayed, 9, { purpose: "replay" }),
      decision(decidedJob, 3),
    ];
    const { jobs, unallocatedReplay } = energyOfJobs(rows, 10);
    expect(jobs.get(decidedJob)?.replayShare.microUsd).toBe(0);
    expect(unallocatedReplay).toEqual([
      { workingDay: 3, energy: { microUsd: 9, label: "converted", priceListVersionIds: [PRICES_1] } },
    ]);
  });

  it("conserves replay energy: shares plus unallocated equal every replay call", () => {
    const replayedA = job(80);
    const replayedB = job(81);
    const decided = [job(82), job(83), job(84)];
    const replayCosts = [7, 11, 13, 101, 3];
    const rows = [
      kindOf(replayedA, KIND_A),
      kindOf(replayedB, KIND_B),
      ...decided.map((j) => kindOf(j, KIND_A)),
      ...call(replayedA, replayCosts[0] ?? 0, { purpose: "replay", day: 3 }),
      ...call(replayedA, replayCosts[1] ?? 0, { purpose: "replay", day: 3 }),
      ...call(replayedA, replayCosts[2] ?? 0, { purpose: "replay", day: 4 }),
      ...call(replayedB, replayCosts[3] ?? 0, { purpose: "replay", day: 3 }),
      ...call(replayedA, replayCosts[4] ?? 0, { purpose: "replay", day: 5 }),
      decision(decided[0] ?? job(0), 3),
      decision(decided[1] ?? job(0), 3),
      decision(decided[2] ?? job(0), 4),
    ];
    const { jobs, unallocatedReplay } = energyOfJobs(rows, 10);
    const shared = [...jobs.values()].reduce((sum, e) => sum + e.replayShare.microUsd, 0);
    const unallocated = unallocatedReplay.reduce((sum, u) => sum + u.energy.microUsd, 0);
    expect(shared + unallocated).toBe(replayCosts.reduce((a, b) => a + b, 0));
    expect(shared).toBe(7 + 11 + 13);
  });
});

// ── INV-9 ────────────────────────────────────────────────────────────

describe("energy: trust labels (INV-9)", () => {
  it("labels a sum with the least trusted label of its parts and lists its price lists once", () => {
    const j = job(90);
    const rows = [
      ...call(j, 10, { purpose: "live", label: "converted", prices: PRICES_1 }),
      ...call(j, 20, { purpose: "live", label: "converted", prices: PRICES_1 }),
      ...call(j, 30, { purpose: "shadow", label: "estimated", prices: PRICES_2 }),
    ];
    const result = energy(rows, j, 10);
    expect(result.live).toEqual({ microUsd: 30, label: "converted", priceListVersionIds: [PRICES_1] });
    expect(result.total).toEqual({ microUsd: 60, label: "estimated", priceListVersionIds: [PRICES_1, PRICES_2] });
  });

  it("carries the replay energy's label into each share and the total", () => {
    const replayed = job(91);
    const decidedJob = job(92);
    const rows = [
      kindOf(replayed, KIND_A),
      kindOf(decidedJob, KIND_A),
      ...call(decidedJob, 10, { purpose: "live", label: "converted" }),
      ...call(replayed, 5, { purpose: "replay", label: "estimated", prices: PRICES_2 }),
      decision(decidedJob, 3),
    ];
    const result = energy(rows, decidedJob, 10);
    expect(result.replayShare.label).toBe("estimated");
    expect(result.total).toEqual({ microUsd: 15, label: "estimated", priceListVersionIds: [PRICES_1, PRICES_2] });
  });

  it("counts calls without a cost as unpriced and adds nothing for them", () => {
    const j = job(93);
    const neverMetered = startedOnly(j, "live");
    const meteredWithoutCost = startedOnly(j, "live");
    const failed = startedOnly(j, "shadow");
    const noCost: ModelCallMetered = {
      _tag: "ModelCallMetered",
      callId: meteredWithoutCost.callId,
      purpose: "live",
      providerReported: false,
    };
    const failure: ModelCallFailed = {
      _tag: "ModelCallFailed",
      callId: failed.callId,
      purpose: "shadow",
      failure: "timeout",
    };
    const rows = [
      ...call(j, 40, { purpose: "live" }),
      neverMetered.row,
      meteredWithoutCost.row,
      row(3, noCost),
      failed.row,
      row(3, failure),
    ];
    const result = energy(rows, j, 10);
    expect(result.total.microUsd).toBe(40);
    expect(result.unpricedCalls).toEqual({ value: 3, label: "counted" });
  });

  it("counts a call metered with a cost even when a failure was also recorded for it", () => {
    const j = job(95);
    const [startedRow, meteredRow] = call(j, 40, { purpose: "live" });
    if (startedRow === undefined || meteredRow === undefined) throw new Error("call gives two rows");
    const callId = (startedRow.event as ModelCallStarted).callId;
    const rows = [startedRow, meteredRow];
    const failure: ModelCallFailed = { _tag: "ModelCallFailed", callId, purpose: "live", failure: "transient" };
    const result = energy([...rows, row(3, failure)], j, 10);
    expect(result.total.microUsd).toBe(40);
    expect(result.unpricedCalls.value).toBe(0);
  });

  it("counts a call with a cost but no provider report as unpriced and adds nothing for it", () => {
    const j = job(96);
    const replayed = job(97);
    const rows = [
      kindOf(replayed, KIND_A),
      kindOf(j, KIND_A),
      ...call(j, 40, { purpose: "live" }),
      ...call(j, 25, { purpose: "live", providerReported: false }),
      ...call(j, 15, { purpose: "shadow", providerReported: false }),
      ...call(replayed, 50, { purpose: "replay", providerReported: false }),
      decision(j, 3),
    ];
    const { jobs, unallocatedReplay, unpricedReplayCalls } = energyOfJobs(rows, 10);
    const result = jobs.get(j);
    expect(result?.total.microUsd).toBe(40);
    expect(result?.unpricedCalls).toEqual({ value: 2, label: "counted" });
    expect(result?.replayShare.microUsd).toBe(0);
    expect(unallocatedReplay).toEqual([]);
    expect(unpricedReplayCalls).toEqual({ value: 1, label: "counted" });
  });

  it("counts a replay call without a cost apart, on no job", () => {
    const replayed = job(94);
    const unpriced = startedOnly(replayed, "replay");
    const { jobs, unallocatedReplay, unpricedReplayCalls } = energyOfJobs([unpriced.row], 10);
    expect(jobs.size).toBe(0);
    expect(unallocatedReplay).toEqual([]);
    expect(unpricedReplayCalls).toEqual({ value: 1, label: "counted" });
  });
});

// ── INV-14 ───────────────────────────────────────────────────────────

describe("energy: as of a working day (INV-14)", () => {
  it("refuses an asOf that is not an integer as a defect", () => {
    expect(() => energyOfJobs([], Number.NaN)).toThrow(RangeError);
    expect(() => energyOfJobs([], 2.5)).toThrow(RangeError);
  });

  it("ignores rows after asOf", () => {
    const j = job(100);
    const replayed = job(101);
    const rows = [
      kindOf(replayed, KIND_A),
      kindOf(j, KIND_A),
      ...call(j, 40, { purpose: "live", day: 3 }),
      ...call(j, 500, { purpose: "live", day: 6 }),
      ...call(replayed, 30, { purpose: "replay", day: 3 }),
      decision(j, 3),
      ...call(replayed, 900, { purpose: "replay", day: 6 }),
      decision(j, 6),
    ];
    const asOf3 = energy(rows, j, 3);
    expect(asOf3.live.microUsd).toBe(40);
    expect(asOf3.replayShare.microUsd).toBe(30);
    expect(asOf3.total.microUsd).toBe(70);
    expect(energy(rows, j, 6).total.microUsd).toBe(40 + 500 + 30 + 900);
  });

  it("counts a call metered after asOf as unpriced as of that day", () => {
    const j = job(102);
    const rows = call(j, 40, { purpose: "live", day: 3, meteredOn: 4 });
    expect(energy(rows, j, 3)).toMatchObject({ unpricedCalls: { value: 1 }, total: { microUsd: 0 } });
    expect(energy(rows, j, 4)).toMatchObject({ unpricedCalls: { value: 0 }, total: { microUsd: 40 } });
  });
});
