/**
 * The judged pool of a kind (AD-14, AD-15, AD-23 rule 8; REQ-172, REQ-383).
 *
 * The jobs of one kind whose latest verdict up to `asOf` falls inside the rolling window: on a working day in
 * (asOf − windowDays, asOf]. The promotion gate and the alarm read from it, and story 40's `judged_pool` projection
 * caches it. Every window and day is a working day (INV-15).
 *
 * The rule reads the record's events in record order, each beside the working day its record row carries (the events
 * themselves hold no day):
 *
 * - events on a working day after `asOf` are ignored entirely;
 * - a job's kind is its last `KindDerived` that names a kind; a job without one is left out;
 * - a job's issued outcome is its last `DecisionIssued`; a job judged without one is kept, with `issued` and `outcome`
 *   absent;
 * - a job's verdict is its last `VerdictReceived`: a later verdict (an override) replaces an earlier one, with its day.
 *
 * Each issued outcome and verdict read is validated against the outcome set, so a value outside it throws. The result
 * is ordered by judged day, newest first, and on the same day by record position, newest first: the gate reads from
 * the newest verdict back.
 *
 * Generic: it takes the pack's outcome set and counted error as an argument, which any `DomainPack` satisfies.
 *
 * Pure (INV-14): values in, values out, no service import. An argument outside the domain is a defect and throws a
 * `RangeError`.
 *
 * @module
 */
import type { JobId } from "@kernel/domain/ids";
import type { Kind } from "@kernel/domain/vocabulary";
import { assertOutcome, assertOutcomeSet, type OutcomeSet, outcome, type VerdictOutcome } from "./outcome.js";

/** One record event beside the working day its record row carries. */
export interface RecordedEvent {
  readonly workingDay: number;
  readonly event: { readonly _tag: string };
}

/** One judged job of the pool. `issued` and `outcome` are absent for a job judged without an issued decision. */
export interface PoolEntry<O extends string> {
  readonly jobId: JobId;
  /** The job's latest verdict up to `asOf`. */
  readonly verdict: O;
  /** The working day of that verdict. */
  readonly judgedDay: number;
  /** The job's last issued outcome. */
  readonly issued?: O;
  /** The verdict against the issued outcome. */
  readonly outcome?: VerdictOutcome<O>;
}

/** Which kind, which window, as of which working day. */
export interface PoolQuery {
  readonly kind: Kind;
  /** The rolling window, in working days. */
  readonly windowDays: number;
  /** The working day the pool is read as of. */
  readonly asOf: number;
}

interface JobState {
  kind?: string;
  issued?: string;
  verdict?: { readonly value: string; readonly day: number; readonly position: number };
}

const field = (event: { readonly _tag: string }, name: string): unknown => (event as Record<string, unknown>)[name];

const stringField = (event: { readonly _tag: string }, name: string): string => {
  const value = field(event, name);
  if (typeof value !== "string") {
    throw new RangeError(`${event._tag} must carry a string ${name}, got ${typeof value}`);
  }
  return value;
};

const assertInteger = (name: string, value: number, minimum: number): void => {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new RangeError(`${name} must be an integer of at least ${minimum}, got ${value}`);
  }
};

/**
 * The judged pool of `query.kind`: its jobs whose latest verdict up to `asOf` falls on a working day in
 * (asOf − windowDays, asOf], newest verdict first.
 *
 * @throws RangeError when `windowDays` is not a positive integer, `asOf` or an event's working day is not a
 * non-negative integer, an issued outcome or verdict lies outside the set's outcomes, or the set is malformed.
 */
export const judgedPool = <O extends string>(
  set: OutcomeSet<O>,
  events: ReadonlyArray<RecordedEvent>,
  query: PoolQuery,
): ReadonlyArray<PoolEntry<O>> => {
  assertOutcomeSet(set);
  assertInteger("windowDays", query.windowDays, 1);
  assertInteger("asOf", query.asOf, 0);

  const jobs = new Map<string, JobState>();
  const stateOf = (jobId: string): JobState => {
    const known = jobs.get(jobId);
    if (known !== undefined) return known;
    const fresh: JobState = {};
    jobs.set(jobId, fresh);
    return fresh;
  };

  events.forEach(({ workingDay, event }, position) => {
    assertInteger("an event's working day", workingDay, 0);
    if (workingDay > query.asOf) return;
    switch (event._tag) {
      case "KindDerived": {
        const kind = field(event, "kind");
        if (kind === undefined) return;
        if (typeof kind !== "string") throw new RangeError(`KindDerived must carry a string kind, got ${typeof kind}`);
        stateOf(stringField(event, "jobId")).kind = kind;
        return;
      }
      case "DecisionIssued": {
        const issued = stringField(event, "outcome");
        assertOutcome(set, "an issued outcome", issued);
        stateOf(stringField(event, "jobId")).issued = issued;
        return;
      }
      case "VerdictReceived": {
        const verdict = stringField(event, "verdict");
        assertOutcome(set, "a verdict", verdict);
        stateOf(stringField(event, "jobId")).verdict = { value: verdict, day: workingDay, position };
        return;
      }
      default:
        return;
    }
  });

  const from = query.asOf - query.windowDays;
  const pool: Array<PoolEntry<O> & { readonly position: number }> = [];
  for (const [jobId, state] of jobs) {
    const verdict = state.verdict;
    if (state.kind !== query.kind || verdict === undefined) continue;
    if (verdict.day <= from || verdict.day > query.asOf) continue;
    // Both values were checked against the set above.
    const judged = verdict.value as O;
    const base = { jobId: jobId as JobId, verdict: judged, judgedDay: verdict.day, position: verdict.position };
    if (state.issued === undefined) {
      pool.push(base);
    } else {
      const issued = state.issued as O;
      pool.push({ ...base, issued, outcome: outcome(set, issued, judged) });
    }
  }

  pool.sort((a, b) => b.judgedDay - a.judgedDay || b.position - a.position);
  return pool.map(({ position: _position, ...entry }) => entry);
};
