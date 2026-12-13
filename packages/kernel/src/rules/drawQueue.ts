/**
 * The queue draw: finance's queue for a working day, by stratum (H21; REQ-164, REQ-165, REQ-166, REQ-383, REQ-452,
 * REQ-453; AD-14, AD-16, AD-23 rule 8, INV-14, INV-16, INV-26).
 *
 * `day-close@1` (story 39) hands {@link drawQueue} the day's jobs, the sampling rate of each earned kind (story 37),
 * and the settings it reads; the rule returns the items `QueueDrawn` records and the excess over the capacity.
 *
 * The order is architecture 1.5.7's: the solo sample and the mix are never cut; the kinds being earned yield.
 *
 * 1. Every job and every golden job is ranked by FNV-1a 32-bit of `${workingDay}:${jobId}`, ties by job id. Every pool
 *    is taken in rank order, so the draw is deterministic and a different working day draws differently. No `Random`.
 * 2. `solo`: per earned kind (a kind with a rate), `round(n · rate / 100)` student acceptances. Never cut.
 * 3. The mix is `round(a · mixedInPercent / 100)` for `a` acceptances drawn (solo and being-earned together), so a day
 *    with no earned kind is still blind. It is split in thirds, the remainder one each to `other-outcome` then
 *    `teacher-decided` ({@link mixThirds}). The thirds are drawn in order from jobs not yet taken, never backfilled:
 *    `other-outcome` (any outcome but the counted error's issued one), `teacher-decided` (teacher level, not a
 *    being-earned candidate), `golden` (the golden set). Never cut.
 * 4. `being-earned`: teacher acceptances of a kind being earned get only the capacity solo and the whole mix leave
 *    ({@link beingEarnedPlaces}): each place adds its share of the mix, so it is the largest count whose items and the
 *    whole mix fit; none when solo and its own mix already reach the capacity.
 * 5. `excess` is how far the items pass the capacity; it is non-zero only when solo and its mix alone pass it.
 * 6. Items come out in rank order, strata interleaved and unmarked but for the stratum field (AD-16).
 *
 * An acceptance is a job whose outcome is the pack's `countedError.issued`; the rule names no outcome (INV-26).
 *
 * Pure (INV-14): values in, values out; it imports only domain types. An argument outside the domain is a defect and
 * throws a `RangeError`, as in `rules/stats`.
 *
 * @module
 */
import type { QueueDrawn, Stratum } from "@kernel/domain/events/queue";
import type { JobId } from "@kernel/domain/ids";
import type { Kind, Level, WorkingDay } from "@kernel/domain/vocabulary";

/** One job of the day: its issued outcome, its kind if it has one, the level of its decision run (absent for a rule). */
export interface DayJob<O extends string> {
  readonly jobId: JobId;
  readonly kind?: Kind;
  readonly outcome: O;
  readonly level?: Level;
}

/** What the draw reads. The settings fields match `SettingValues` by shape. */
export interface QueueDrawInput<O extends string> {
  readonly workingDay: WorkingDay;
  readonly jobs: ReadonlyArray<DayJob<O>>;
  /** Percent 0..100 per earned kind (story 37's sampling rate). A kind with a rate is earned. */
  readonly rates: ReadonlyMap<Kind, number>;
  readonly queueCapacity: number;
  readonly mixedInPercent: number;
  readonly kindsBeingEarned: ReadonlyArray<Kind>;
  readonly goldenSet: ReadonlyArray<{ readonly jobId: JobId; readonly kind: Kind }>;
}

/** The part of a domain pack the draw reads: its outcome set and its counted error. */
export interface QueueDrawPack<O extends string> {
  readonly outcomes: readonly [O, ...Array<O>];
  readonly countedError: { readonly issued: O; readonly judged: O };
}

export type QueueItem = QueueDrawn["items"][number];

const assertPercent = (name: string, value: number): void => {
  if (!(value >= 0 && value <= 100)) {
    throw new RangeError(`${name} must lie in [0, 100], got ${value}`);
  }
};

const assertCapacity = (value: number): void => {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`queueCapacity must be a non-negative integer, got ${value}`);
  }
};

/** FNV-1a, 32 bits, over the string's UTF-16 code units (ids and days are ASCII). */
const fnv1a = (text: string): number => {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
};

/** Orders job ids by their rank on the working day, ties by job id. */
const byRank = (workingDay: WorkingDay) => {
  const ranks = new Map<string, number>();
  const rank = (jobId: string): number => {
    let value = ranks.get(jobId);
    if (value === undefined) {
      value = fnv1a(`${workingDay}:${jobId}`);
      ranks.set(jobId, value);
    }
    return value;
  };
  return (a: string, b: string): number => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0);
};

/** The mix for `acceptances` acceptances drawn, as [other-outcome, teacher-decided, golden]. 72 → 6/6/6, 100 → 9/8/8. */
export const mixThirds = (acceptances: number, mixedInPercent: number): readonly [number, number, number] => {
  const total = Math.round((acceptances * mixedInPercent) / 100);
  const third = Math.floor(total / 3);
  const rest = total - 3 * third;
  return [third + (rest >= 1 ? 1 : 0), third + (rest >= 2 ? 1 : 0), third];
};

/**
 * Being-earned yields: it gets only the capacity solo and the whole mix leave. Given the item count `itemsFor(b)` of
 * the draw with `b` being-earned places, returns the largest `b ≤ pool` whose draw fits the capacity, else 0.
 */
export const beingEarnedPlaces = (pool: number, capacity: number, itemsFor: (places: number) => number): number => {
  for (let b = pool; b > 0; b--) {
    if (itemsFor(b) <= capacity) return b;
  }
  return 0;
};

/** Draws finance's queue for the working day. */
export const drawQueue = <O extends string>(
  pack: QueueDrawPack<O>,
  input: QueueDrawInput<O>,
): { readonly items: QueueDrawn["items"]; readonly excess: number } => {
  // 1. Validate.
  const outcomes = new Set<string>(pack.outcomes);
  const seen = new Set<string>();
  for (const job of input.jobs) {
    if (!outcomes.has(job.outcome)) {
      throw new RangeError(`job ${job.jobId} has outcome "${job.outcome}", which is not in the pack's outcome set`);
    }
    if (seen.has(job.jobId)) {
      throw new RangeError(`job ${job.jobId} appears twice in the day's jobs`);
    }
    seen.add(job.jobId);
  }
  for (const [kind, rate] of input.rates) assertPercent(`the rate of kind ${kind}`, rate);
  assertPercent("mixedInPercent", input.mixedInPercent);
  assertCapacity(input.queueCapacity);

  const compare = byRank(input.workingDay);
  const jobs = [...input.jobs].sort((a, b) => compare(a.jobId, b.jobId));
  const issued = pack.countedError.issued;
  const beingEarned = new Set<Kind>(input.kindsBeingEarned);
  const isBeingEarnedCandidate = (job: DayJob<O>): boolean =>
    job.level === "teacher" && job.outcome === issued && job.kind !== undefined && beingEarned.has(job.kind);

  const take = (taken: Map<JobId, Stratum>, candidates: ReadonlyArray<JobId>, stratum: Stratum, count: number) => {
    let left = count;
    for (const jobId of candidates) {
      if (left <= 0) return;
      if (taken.has(jobId)) continue;
      taken.set(jobId, stratum);
      left--;
    }
  };

  // 2. Solo, per earned kind, never cut.
  const soloPools = new Map<Kind, Array<JobId>>();
  for (const job of jobs) {
    if (job.level === "student" && job.outcome === issued && job.kind !== undefined && input.rates.has(job.kind)) {
      const pool = soloPools.get(job.kind) ?? [];
      pool.push(job.jobId);
      soloPools.set(job.kind, pool);
    }
  }
  const solo = new Map<JobId, Stratum>();
  for (const [kind, pool] of soloPools) {
    take(solo, pool, "solo", Math.round((pool.length * (input.rates.get(kind) ?? 0)) / 100));
  }

  // 3 and 4. The mix for solo and `places` being-earned acceptances, then being-earned in what is left.
  const otherOutcome = jobs.filter((job) => job.outcome !== issued).map((job) => job.jobId);
  const teacherDecided = jobs
    .filter((job) => job.level === "teacher" && !isBeingEarnedCandidate(job))
    .map((job) => job.jobId);
  const golden = [...new Set(input.goldenSet.map((entry) => entry.jobId))].sort(compare);
  // A golden-set job is drawn as golden only, so being-earned fills exactly the places its mix was sized for.
  const goldenIds = new Set<JobId>(golden);
  const beingEarnedPool = jobs
    .filter((job) => isBeingEarnedCandidate(job) && !goldenIds.has(job.jobId))
    .map((job) => job.jobId);

  const drawWith = (places: number): Map<JobId, Stratum> => {
    const taken = new Map(solo);
    const [rejections, teacher, goldenCount] = mixThirds(solo.size + places, input.mixedInPercent);
    take(taken, otherOutcome, "other-outcome", rejections);
    take(taken, teacherDecided, "teacher-decided", teacher);
    take(taken, golden, "golden", goldenCount);
    take(taken, beingEarnedPool, "being-earned", places);
    return taken;
  };
  const places = beingEarnedPlaces(beingEarnedPool.length, input.queueCapacity, (b) => drawWith(b).size);
  const taken = drawWith(places);

  // 5 and 6. The excess, and the items interleaved by rank.
  const items = [...taken.keys()].sort(compare).map((jobId) => ({ jobId, stratum: taken.get(jobId) as Stratum }));
  return { items, excess: Math.max(0, items.length - input.queueCapacity) };
};
