/**
 * The alarm of a kind (AD-14, AD-15, AD-23 rule 8, AD-24; REQ-198, REQ-199, REQ-200, REQ-383, REQ-400).
 *
 * Over each window of 5, 10 and 20 working days, the alarm counts the kind's judged jobs whose issued outcome is the
 * counted error's `issued` outcome and was issued by the student alone, live; and of those, the counted errors. It
 * fires in a window when that many counted errors or more have a chance under 5% at a true rate of 1%: 3 in 60, 4 in
 * 120, 6 in 240 at 12 judged a working day. The exact binomial tail comes from `rules/stats` (INV-27); this file does
 * no probability arithmetic of its own. `day-close@1` evaluates it, and a firing window is the one a demotion names.
 *
 * The population, read in record order up to `asOf` (INV-15), beside `judgedPool`'s window (asOf − w, asOf]:
 *
 * - a job counts when its issued outcome is the counted error's `issued` outcome and its last issued decision passes
 *   {@link isCounted}: issued by a run at the student level, standing in the record after the kind was last earned
 *   (the ladder's `earnedAt`), on a job not drawn with stratum `golden` in any queue draw up to `asOf`;
 * - so a kind never earned has empty windows, and a kind earned again starts with empty windows: decisions of an
 *   earlier grant are left out;
 * - a job with no issued decision (a replay issues nothing) is left out.
 *
 * The alarm does not read whether the kind is earned now: the last grant's decisions stay in the windows after a
 * demotion, so it keeps reporting `fired` for a kind no longer earned. The caller that demotes checks the ladder first.
 *
 * Receipt reading (documented, not coded): the population is the student's live solo acceptances of the kind since it
 * was last earned, and a counted error is a wrong acceptance.
 *
 * Generic: it takes the pack's outcome set and counted error as an argument, which any `DomainPack` satisfies.
 *
 * Pure (INV-14): values in, values out, no service import. An argument outside the domain is a defect and throws a
 * `RangeError`.
 *
 * @module
 */
import type { Kind } from "@kernel/domain/vocabulary";
import { judgedPool, type RecordedEvent } from "./judgedPool.js";
import { ladder } from "./ladder.js";
import { assertOutcomeSet, type OutcomeSet } from "./outcome.js";
import { binomialAtLeast } from "./stats.js";

/** The true counted-error rate the alarm tests against. */
export const alarmRate = 0.01;

/** The alarm fires when the window's count has a chance under this at {@link alarmRate}. */
export const alarmChance = 0.05;

/** The alarm's windows, in working days, shortest first. */
export const alarmWindows = [5, 10, 20] as const;

/** One of the alarm's windows. */
export type AlarmWindowDays = (typeof alarmWindows)[number];

/** The alarm over one window. */
export interface AlarmWindow {
  readonly windowDays: AlarmWindowDays;
  /** The window's judged population. */
  readonly judged: number;
  /** Its counted errors. */
  readonly countedErrors: number;
  /** The chance of that many counted errors or more in `judged` at {@link alarmRate}. */
  readonly chance: number;
  /** Whether `chance` lies under {@link alarmChance}. */
  readonly fires: boolean;
}

/** The alarm as of a working day. `fired` is the shortest firing window, absent when none fires. */
export interface Alarm {
  readonly windows: ReadonlyArray<AlarmWindow>;
  readonly fired?: AlarmWindow;
}

/** Which kind, as of which working day. */
export interface AlarmQuery {
  readonly kind: Kind;
  /** The working day the alarm is read as of. */
  readonly asOf: number;
}

/** Who issued a decision: the `by` of a `DecisionIssued` event. */
export interface IssuedBy {
  readonly _tag: string;
  readonly level?: unknown;
}

/** A job's last issued decision: who issued it, and its record position (index in the events). */
export interface IssuedDecision {
  readonly jobId: string;
  readonly by: IssuedBy;
  readonly position: number;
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

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/**
 * Whether the alarm counts a job's last issued decision (REQ-199, architect's reading): a run at the student level
 * issued it (shadow and replay runs issue nothing, so it is solo and live), it stands in the record after the kind was
 * last earned (`earnedAt`, absent when the kind was never earned), and the job was not drawn with stratum `golden`.
 */
export const isCounted = (
  decision: IssuedDecision,
  earnedAt: number | undefined,
  golden: ReadonlySet<string>,
): boolean =>
  decision.by._tag === "Run" &&
  decision.by.level === "student" &&
  earnedAt !== undefined &&
  decision.position > earnedAt &&
  !golden.has(decision.jobId);

/**
 * The alarm's verdict on one window: the chance of `countedErrors` or more in `judged` at {@link alarmRate}, and
 * whether it lies under {@link alarmChance}.
 *
 * @throws RangeError when either count is not a non-negative integer or `countedErrors` exceeds `judged`.
 */
export const windowFires = (countedErrors: number, judged: number): { chance: number; fires: boolean } => {
  assertInteger("countedErrors", countedErrors, 0);
  assertInteger("judged", judged, 0);
  if (countedErrors > judged) {
    throw new RangeError(`countedErrors must not exceed judged, got ${countedErrors} of ${judged}`);
  }
  const chance = binomialAtLeast(countedErrors, judged, alarmRate);
  return { chance, fires: chance < alarmChance };
};

/**
 * The alarm of `query.kind` as of `query.asOf`, over each of {@link alarmWindows}.
 *
 * @throws RangeError when `asOf` or an event's working day is not a non-negative integer, the set is malformed, an
 * issued outcome or verdict lies outside it, a `DecisionIssued` carries no well-formed `by`, a `QueueDrawn` carries
 * no list of items, or a ladder event is malformed.
 */
export const alarm = <O extends string>(
  set: OutcomeSet<O>,
  events: ReadonlyArray<RecordedEvent>,
  query: AlarmQuery,
): Alarm => {
  assertOutcomeSet(set);
  assertInteger("asOf", query.asOf, 0);

  const lastDecision = new Map<string, IssuedDecision>();
  const golden = new Set<string>();
  events.forEach(({ workingDay, event }, position) => {
    assertInteger("an event's working day", workingDay, 0);
    if (workingDay > query.asOf) return;
    switch (event._tag) {
      case "DecisionIssued": {
        const by = field(event, "by");
        if (!isRecord(by) || typeof by._tag !== "string") {
          throw new RangeError("DecisionIssued must carry a tagged by");
        }
        const jobId = stringField(event, "jobId");
        lastDecision.set(jobId, { jobId, by: { _tag: by._tag, level: by.level }, position });
        return;
      }
      case "QueueDrawn": {
        const items = field(event, "items");
        if (!Array.isArray(items)) throw new RangeError("QueueDrawn must carry an array of items");
        for (const item of items) {
          if (!isRecord(item) || typeof item.jobId !== "string" || typeof item.stratum !== "string") {
            throw new RangeError("a QueueDrawn item must carry a string jobId and stratum");
          }
          if (item.stratum === "golden") golden.add(item.jobId);
        }
        return;
      }
      default:
        return;
    }
  });
  const earnedAt = ladder(events, query.asOf).earnedAt.get(query.kind);

  const windows = alarmWindows.map((windowDays): AlarmWindow => {
    const population = judgedPool(set, events, { kind: query.kind, windowDays, asOf: query.asOf }).filter((entry) => {
      const decision = lastDecision.get(entry.jobId);
      return (
        entry.issued === set.countedError.issued && decision !== undefined && isCounted(decision, earnedAt, golden)
      );
    });
    const countedErrors = population.filter(
      (entry) => entry.outcome?._tag === "Reversed" && entry.outcome.counted,
    ).length;
    return { windowDays, judged: population.length, countedErrors, ...windowFires(countedErrors, population.length) };
  });

  const fired = windows.find((window) => window.fires);
  return fired === undefined ? { windows } : { windows, fired };
};
