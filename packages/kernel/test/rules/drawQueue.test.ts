import { describe, expect, it } from "@effect/vitest";
import type { Stratum } from "@kernel/domain/events/queue";
import { JobId } from "@kernel/domain/ids";
import { Kind, type Level, WorkingDay } from "@kernel/domain/vocabulary";
import {
  beingEarnedPlaces,
  type DayJob,
  drawQueue,
  mixThirds,
  type QueueDrawInput,
} from "@kernel/kernel/rules/drawQueue";
import { defaultSettingValues } from "@kernel/kernel/settings/SettingValues";
import { stubPack } from "@kernel/test-utils/stubPack";

type Outcome = (typeof stubPack.outcomes)[number];

const kindA = Kind.make("kind-a");
const kindB = Kind.make("kind-b");
const kindC = Kind.make("kind-c");
const day = WorkingDay.make(12);

let next = 0;
const newJobId = (): JobId => JobId.make(`01937a00-0000-7000-8000-${(next++).toString(16).padStart(12, "0")}`);

/** `count` jobs of one shape, each with a new job id. */
const jobsOf = (count: number, shape: { kind?: Kind; outcome: Outcome; level?: Level }): Array<DayJob<Outcome>> =>
  Array.from({ length: count }, () => ({ jobId: newJobId(), ...shape }));

const goldenOf = (count: number) => Array.from({ length: count }, () => ({ jobId: newJobId(), kind: kindC }));

const baseInput = (overrides: Partial<QueueDrawInput<Outcome>>): QueueDrawInput<Outcome> => ({
  workingDay: day,
  jobs: [],
  rates: new Map(),
  queueCapacity: defaultSettingValues.queueCapacity,
  mixedInPercent: defaultSettingValues.mixedInPercent,
  kindsBeingEarned: [],
  goldenSet: [],
  ...overrides,
});

const counts = (items: ReadonlyArray<{ stratum: Stratum }>): Record<Stratum, number> => {
  const result: Record<Stratum, number> = {
    solo: 0,
    "being-earned": 0,
    "other-outcome": 0,
    "teacher-decided": 0,
    golden: 0,
  };
  for (const item of items) result[item.stratum]++;
  return result;
};

/** The shape every draw must have: each job once, only `jobId` and `stratum`. */
const expectWellFormed = (items: ReadonlyArray<{ jobId: JobId; stratum: Stratum }>) => {
  expect(new Set(items.map((item) => item.jobId)).size).toBe(items.length);
  for (const item of items) expect(Object.keys(item).sort()).toEqual(["jobId", "stratum"]);
};

/** Items grouped by stratum would change stratum at most (strata − 1) times. */
const expectInterleaved = (items: ReadonlyArray<{ stratum: Stratum }>) => {
  const strata = new Set(items.map((item) => item.stratum)).size;
  let changes = 0;
  for (let i = 1; i < items.length; i++) if (items[i].stratum !== items[i - 1].stratum) changes++;
  expect(changes).toBeGreaterThan(strata - 1);
};

/** A day: `solo` student acceptances of earned kind A at 100%, `earning` teacher acceptances of kind B being earned,
 * and `pool` jobs in each mix pool (rejections, teacher-decided of kind C, golden). */
const dayOf = (shape: {
  solo: number;
  earning: number;
  pool?: number;
  queueCapacity: number;
  mixedInPercent?: number;
}): QueueDrawInput<Outcome> => {
  const pool = shape.pool ?? 20;
  return baseInput({
    jobs: [
      ...jobsOf(shape.solo, { kind: kindA, outcome: "no", level: "student" }),
      ...jobsOf(shape.earning, { kind: kindB, outcome: "no", level: "teacher" }),
      ...jobsOf(pool, { kind: kindA, outcome: "yes", level: "student" }),
      ...jobsOf(pool, { kind: kindC, outcome: "no", level: "teacher" }),
    ],
    rates: shape.solo > 0 ? new Map([[kindA, 100]]) : new Map(),
    kindsBeingEarned: [kindB],
    goldenSet: goldenOf(pool),
    queueCapacity: shape.queueCapacity,
    mixedInPercent: shape.mixedInPercent ?? defaultSettingValues.mixedInPercent,
  });
};

const strata = (
  solo: number,
  beingEarned: number,
  [rejections, teacher, golden]: readonly [number, number, number],
): Record<Stratum, number> => ({
  solo,
  "being-earned": beingEarned,
  "other-outcome": rejections,
  "teacher-decided": teacher,
  golden,
});

describe("drawQueue", () => {
  it("REQ-164: solo at its rate, being-earned in the ten places left, the mix of all 82 acceptances", () => {
    const input = baseInput({
      jobs: [
        ...jobsOf(288, { kind: kindA, outcome: "no", level: "student" }),
        ...jobsOf(40, { kind: kindB, outcome: "no", level: "teacher" }),
        ...jobsOf(10, { kind: kindA, outcome: "yes", level: "student" }),
        ...jobsOf(10, { kind: kindC, outcome: "no", level: "teacher" }),
      ],
      rates: new Map([[kindA, 25]]),
      kindsBeingEarned: [kindB],
      goldenSet: goldenOf(10),
      queueCapacity: 103,
      mixedInPercent: 25,
    });
    const { items, excess } = drawQueue(stubPack, input);
    // round(82 · 0.25) = 21 = 7/7/7.
    expect(counts(items)).toEqual(strata(72, 10, [7, 7, 7]));
    expect(items).toHaveLength(103);
    expect(excess).toBe(0);
    expectWellFormed(items);
    expectInterleaved(items);
  });

  it("REQ-165: 72 acceptances drawn, solo and being-earned together, add 6, 6 and 6", () => {
    const { items, excess } = drawQueue(stubPack, dayOf({ solo: 60, earning: 12, queueCapacity: 1000 }));
    expect(counts(items)).toEqual(strata(60, 12, [6, 6, 6]));
    expect(excess).toBe(0);
    expectWellFormed(items);
    expectInterleaved(items);
  });

  it("REQ-165: a day with no earned kind still gets its mix", () => {
    const { items, excess } = drawQueue(stubPack, dayOf({ solo: 0, earning: 40, queueCapacity: 50 }));
    expect(counts(items)).toEqual(strata(0, 40, [4, 3, 3]));
    expect(items).toHaveLength(50);
    expect(excess).toBe(0);
    expectWellFormed(items);
    expectInterleaved(items);
  });

  it("REQ-165: the mix of 72 acceptances at the default setting is 6/6/6, of 100 is 9/8/8, of 40 is 4/3/3", () => {
    expect(mixThirds(72, defaultSettingValues.mixedInPercent)).toEqual([6, 6, 6]);
    expect(mixThirds(100, defaultSettingValues.mixedInPercent)).toEqual([9, 8, 8]);
    expect(mixThirds(40, defaultSettingValues.mixedInPercent)).toEqual([4, 3, 3]);
  });

  it("REQ-166: the capacity limits only being-earned: solo 72 with its mix of 18 leaves none of 40", () => {
    const { items, excess } = drawQueue(
      stubPack,
      dayOf({ solo: 72, earning: 40, queueCapacity: defaultSettingValues.queueCapacity }),
    );
    expect(counts(items)).toEqual(strata(72, 0, [6, 6, 6]));
    expect(items).toHaveLength(90);
    expect(excess).toBe(0);
    expectWellFormed(items);
    expectInterleaved(items);
  });

  it("being-earned yields: it gets only the capacity solo and the whole mix leave", () => {
    // Each place adds its share of the mix: 72 + b + mix(72 + b) ≤ capacity.
    const itemsFor = (b: number) => 72 + b + mixThirds(72 + b, 25).reduce((sum, n) => sum + n, 0);
    expect(beingEarnedPlaces(40, 90, itemsFor)).toBe(0);
    expect(beingEarnedPlaces(40, 103, itemsFor)).toBe(10);
    expect(beingEarnedPlaces(5, 103, itemsFor)).toBe(5);
    expect(beingEarnedPlaces(40, 50, itemsFor)).toBe(0);
    // On a real day (REQ-164's): being-earned gets what solo and the whole mix leave, and nothing at 90.
    for (const [queueCapacity, places] of [
      [103, 10],
      [90, 0],
    ] as const) {
      const { items, excess } = drawQueue(stubPack, dayOf({ solo: 72, earning: 40, queueCapacity }));
      const drawn = counts(items);
      expect(drawn["being-earned"]).toBe(places);
      expect(drawn["being-earned"]).toBe(beingEarnedPlaces(40, queueCapacity, itemsFor));
      expect(items).toHaveLength(queueCapacity);
      expect(excess).toBe(0);
    }
  });

  it("a golden job that is a being-earned candidate is drawn once, as golden, and the mix fits what is drawn", () => {
    const input = dayOf({ solo: 12, earning: 6, pool: 6, queueCapacity: 1000, mixedInPercent: 100 });
    const goldenEarning = input.jobs.filter((job) => job.kind === kindB).slice(0, 2);
    const { items } = drawQueue(stubPack, {
      ...input,
      goldenSet: [...goldenEarning.map((job) => ({ jobId: job.jobId, kind: kindB })), ...input.goldenSet.slice(0, 3)],
    });
    expectWellFormed(items);
    const stratumOf = new Map(items.map((item) => [item.jobId, item.stratum]));
    for (const job of goldenEarning) expect(stratumOf.get(job.jobId)).toBe("golden");
    const drawn = counts(items);
    expect(drawn.solo).toBe(12);
    expect(drawn["being-earned"]).toBe(4);
    // The mix is sized for the 12 + 4 acceptances drawn: 16 at 100% = 6/5/5, every pool deep enough.
    expect([drawn["other-outcome"], drawn["teacher-decided"], drawn.golden]).toEqual(
      mixThirds(drawn.solo + drawn["being-earned"], 100),
    );
    expect(drawn.golden).toBe(5);
  });

  it("REQ-452: a solo sample of 100 with its mix of 25 is drawn whole at capacity 90, no being-earned", () => {
    const { items } = drawQueue(
      stubPack,
      dayOf({
        solo: 100,
        earning: 40,
        queueCapacity: defaultSettingValues.queueCapacity,
        mixedInPercent: defaultSettingValues.mixedInPercent,
      }),
    );
    expect(counts(items)).toEqual(strata(100, 0, [9, 8, 8]));
    expect(items).toHaveLength(125);
    expectWellFormed(items);
    expectInterleaved(items);
  });

  it("REQ-453: the draw returns the excess of solo and its mix over the capacity", () => {
    const { excess } = drawQueue(
      stubPack,
      dayOf({ solo: 100, earning: 40, queueCapacity: defaultSettingValues.queueCapacity }),
    );
    expect(excess).toBe(35);
  });

  it("REQ-383: with the stub pack, student 'no' is solo, being-earned teacher 'no' is being-earned, every drawn 'yes' is other-outcome", () => {
    const solo = jobsOf(8, { kind: kindA, outcome: "no", level: "student" });
    const earning = jobsOf(4, { kind: kindB, outcome: "no", level: "teacher" });
    const other = jobsOf(4, { kind: kindA, outcome: "yes", level: "student" });
    const input = baseInput({
      jobs: [...solo, ...earning, ...other],
      rates: new Map([[kindA, 100]]),
      kindsBeingEarned: [kindB],
      mixedInPercent: 25,
    });
    const { items } = drawQueue(stubPack, input);
    const outcomeOf = new Map(input.jobs.map((job) => [job.jobId, job.outcome]));
    const stratumOf = new Map(items.map((item) => [item.jobId, item.stratum]));
    for (const job of solo) expect(stratumOf.get(job.jobId)).toBe("solo");
    for (const job of earning) expect(stratumOf.get(job.jobId)).toBe("being-earned");
    // 12 acceptances drawn: mix round(3) = 1/1/1; only the rejection third finds a job.
    expect(counts(items)).toEqual(strata(8, 4, [1, 0, 0]));
    for (const item of items) {
      expect(item.stratum === "other-outcome").toBe(outcomeOf.get(item.jobId) === "yes");
    }
  });

  it("EDGE-short: a pool shorter than its third is not backfilled from other mix strata", () => {
    const input = dayOf({ solo: 72, earning: 0, queueCapacity: 90 });
    const { items, excess } = drawQueue(stubPack, {
      ...input,
      jobs: [
        ...input.jobs.filter((job) => job.outcome === "no"),
        ...jobsOf(2, { kind: kindA, outcome: "yes", level: "student" }),
      ],
    });
    expect(counts(items)).toEqual(strata(72, 0, [2, 6, 6]));
    expect(excess).toBe(0);
    expectWellFormed(items);
  });

  it("EDGE-zero: capacity 0 still draws solo and its mix, all of it excess, and no being-earned", () => {
    const { items, excess } = drawQueue(stubPack, dayOf({ solo: 72, earning: 40, queueCapacity: 0 }));
    expect(counts(items)).toEqual(strata(72, 0, [6, 6, 6]));
    expect(excess).toBe(90);
  });

  it("EDGE-zero: mixed-in 0 draws no mix", () => {
    const { items, excess } = drawQueue(
      stubPack,
      dayOf({ solo: 72, earning: 40, queueCapacity: 90, mixedInPercent: 0 }),
    );
    expect(counts(items)).toEqual(strata(72, 18, [0, 0, 0]));
    expect(excess).toBe(0);
  });

  it("EDGE-zero: capacity 0 and nothing earned draws nothing", () => {
    expect(drawQueue(stubPack, dayOf({ solo: 0, earning: 40, queueCapacity: 0 }))).toEqual({ items: [], excess: 0 });
  });

  it("EDGE-once: a golden job in the day's jobs and a job eligible for two strata appear once", () => {
    const solo = jobsOf(12, { kind: kindA, outcome: "no", level: "student" });
    const both = jobsOf(12, { kind: kindC, outcome: "yes", level: "teacher" });
    const { items } = drawQueue(
      stubPack,
      baseInput({
        jobs: [...solo, ...both],
        rates: new Map([[kindA, 100]]),
        mixedInPercent: 100,
        goldenSet: [...solo, ...both].map((job) => ({ jobId: job.jobId, kind: kindA })),
      }),
    );
    expectWellFormed(items);
    // Mix of 12 at 100% = 4/4/4; every candidate is in the day, so each stratum still finds 4 untaken.
    expect(counts(items)).toEqual(strata(12, 0, [4, 4, 4]));
  });

  it("EDGE-det: the same input draws the same queue; another working day ranks differently", () => {
    const input = dayOf({ solo: 72, earning: 40, queueCapacity: 120 });
    const first = drawQueue(stubPack, input);
    expect(drawQueue(stubPack, input)).toEqual(first);
    const other = drawQueue(stubPack, { ...input, workingDay: WorkingDay.make(13) });
    expect(other.items.map((item) => item.jobId)).not.toEqual(first.items.map((item) => item.jobId));
  });

  describe("EDGE-bad: an argument outside the domain is a defect", () => {
    const job = jobsOf(1, { kind: kindA, outcome: "no", level: "student" })[0];
    const cases: ReadonlyArray<readonly [string, QueueDrawInput<Outcome>]> = [
      ["an outcome not in the pack", baseInput({ jobs: [{ ...job, outcome: "maybe" as Outcome }] })],
      ["a duplicate job id", baseInput({ jobs: [job, job] })],
      ["a rate above 100", baseInput({ rates: new Map([[kindA, 101]]) })],
      ["a rate below 0", baseInput({ rates: new Map([[kindA, -1]]) })],
      ["a mixed-in percent above 100", baseInput({ mixedInPercent: 101 })],
      ["a mixed-in percent that is not a number", baseInput({ mixedInPercent: Number.NaN })],
      ["a negative capacity", baseInput({ queueCapacity: -1 })],
      ["a non-integer capacity", baseInput({ queueCapacity: 1.5 })],
    ];
    for (const [name, input] of cases) {
      it(`throws a RangeError on ${name}`, () => {
        expect(() => drawQueue(stubPack, input)).toThrow(RangeError);
      });
    }
  });
});
