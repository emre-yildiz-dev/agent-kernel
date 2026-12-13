/**
 * The suggested run budget (story 60, REQ-231, H5, AD-8, AD-13): per identity, three times the median metered run.
 * The kernel only shows it, in the `settingsLog` export; only an operator change to `runBudgets` applies it. Nothing
 * is written here.
 *
 * Which runs count: a run with a `RunStarted` and a `RunEnded` that did not stop on its budget, of a purpose that
 * prices the identity's own work (story 62, REQ-408), whose model calls all ended, each with a `ModelCallMetered` that
 * carries a cost or with a `ModelCallFailed`, and at least one of them carrying a cost. Its cost is the sum of its
 * calls' `cost.microUsd`.
 *
 * The purpose, read from `RunStarted`'s `purpose`, `subject._tag` and `identity` (`countsFor`): a `Job` run that is
 * `live` or `shadow`; a `Question` run of the `analyst` that is `question`; a `Distillation` run of the `distiller`
 * that is not `replay`. Nothing else counts: never a replay, and never a run whose purpose or subject is missing or
 * unknown. A run whose cost is unknown (a call with no end yet, or metered with
 * no cost) is left out, never counted as zero. A scoring-model call has no run and counts for no identity.
 *
 * The median of an even count is the mean of the two middle runs. The suggestion is rounded up to a whole micro-USD
 * and labelled `estimated`: it is a rule's guess at a limit, not a metered quantity. The number of runs it is taken
 * from is labelled `counted`. An identity with no counted run is not listed.
 */
import type { DbShape } from "@kernel/db/Db";
import { events } from "@kernel/db/schema/record";
import type { SuggestedBudget } from "@kernel/domain/messages/out/exports/settingsLog";
import { asc, inArray } from "drizzle-orm";
import { Effect } from "effect";

/** Three times the median of `costs`, rounded up to a whole micro-USD; undefined for no costs. */
export const threeTimesMedian = (costs: ReadonlyArray<number>): number | undefined => {
  if (costs.length === 0) return undefined;
  const sorted = [...costs].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle] ?? 0;
  // Three times the mean of the two middle runs, kept in integers: 3 * (a + b) / 2.
  if (sorted.length % 2 === 1) return 3 * upper;
  const lower = sorted[middle - 1] ?? 0;
  return Math.ceil((3 * (lower + upper)) / 2);
};

/** The run and call events as the fold reads them: type and payload, in append order. */
export interface RunEventRow {
  readonly type: string;
  readonly payload: unknown;
}

interface Run {
  identity?: string;
  /** Its `RunStarted` names a purpose this suggestion prices (`countsFor`). */
  counts?: boolean;
  ended: boolean;
  stopped?: boolean;
  calls: Array<string>;
}

interface Call {
  ended: boolean;
  failed: boolean;
  microUsd?: number;
}

const field = (payload: unknown, key: string): unknown =>
  typeof payload === "object" && payload !== null ? (payload as Readonly<Record<string, unknown>>)[key] : undefined;

/** The purposes a distillation runs under; `replay` is left out of the suggestion like every replay. */
const DISTILLATION_PURPOSES: ReadonlySet<unknown> = new Set(["live", "shadow", "question"]);

/**
 * Whether a run of `identity` with this `RunStarted` payload is one the suggestion prices: a job's live or shadow run,
 * the analyst's question run, the distiller's distillation that is not a replay. Missing or unknown fields never count.
 */
export const countsFor = (identity: string, payload: unknown): boolean => {
  const purpose = field(payload, "purpose");
  switch (field(field(payload, "subject"), "_tag")) {
    case "Job":
      return purpose === "live" || purpose === "shadow";
    case "Question":
      return identity === "analyst" && purpose === "question";
    case "Distillation":
      return identity === "distiller" && DISTILLATION_PURPOSES.has(purpose);
    default:
      return false;
  }
};

/** The pure fold: run and call events in, one suggestion per identity with a counted run, by identity name. */
export const suggestedBudgetsOf = (rows: ReadonlyArray<RunEventRow>): ReadonlyArray<SuggestedBudget> => {
  const runs = new Map<string, Run>();
  const calls = new Map<string, Call>();
  const runOf = (runId: string): Run => {
    const known = runs.get(runId);
    if (known !== undefined) return known;
    const fresh: Run = { ended: false, calls: [] };
    runs.set(runId, fresh);
    return fresh;
  };
  for (const { type, payload } of rows) {
    const runId = field(payload, "runId");
    const callId = field(payload, "callId");
    switch (type) {
      case "RunStarted": {
        const identity = field(payload, "identity");
        if (typeof runId === "string" && typeof identity === "string") {
          const run = runOf(runId);
          run.identity = identity;
          run.counts = countsFor(identity, payload);
        }
        break;
      }
      case "RunEnded":
        if (typeof runId !== "string") break;
        runOf(runId).ended = true;
        // A run stopped on its budget cost about the limit itself: it would feed the limit back into its suggestion.
        if (field(field(payload, "ending"), "_tag") === "StoppedOnBudget") runOf(runId).stopped = true;
        break;
      case "ModelCallStarted":
        if (typeof callId !== "string") break;
        calls.set(callId, { ended: false, failed: false });
        if (typeof runId === "string") runOf(runId).calls.push(callId);
        break;
      case "ModelCallMetered": {
        const call = typeof callId === "string" ? calls.get(callId) : undefined;
        if (call === undefined) break;
        call.ended = true;
        const microUsd = field(field(payload, "cost"), "microUsd");
        if (typeof microUsd === "number") call.microUsd = microUsd;
        break;
      }
      case "ModelCallFailed": {
        const call = typeof callId === "string" ? calls.get(callId) : undefined;
        // A failed call bills nothing the meter knows; it ends the call.
        if (call !== undefined) {
          call.ended = true;
          call.failed = true;
        }
        break;
      }
    }
  }

  const costs = new Map<string, Array<number>>();
  for (const run of runs.values()) {
    if (
      run.identity === undefined ||
      run.counts !== true ||
      !run.ended ||
      run.stopped === true ||
      run.calls.length === 0
    )
      continue;
    let total = 0;
    let priced = 0;
    let known = true;
    for (const callId of run.calls) {
      const call = calls.get(callId);
      if (call === undefined || !call.ended) {
        known = false;
        break;
      }
      if (call.microUsd !== undefined) {
        total += call.microUsd;
        priced++;
      } else if (!call.failed) {
        // Metered with no cost: the run's cost is unknown.
        known = false;
        break;
      }
    }
    if (!known || priced === 0) continue;
    const list = costs.get(run.identity) ?? [];
    list.push(total);
    costs.set(run.identity, list);
  }

  const out: Array<SuggestedBudget> = [];
  for (const identity of [...costs.keys()].sort()) {
    const list = costs.get(identity) ?? [];
    const microUsd = threeTimesMedian(list);
    if (microUsd === undefined) continue;
    out.push({
      identity,
      microUsd: { value: microUsd, label: "estimated" },
      runs: { value: list.length, label: "counted" },
    });
  }
  return out;
};

/** The event types the suggestion reads. */
export const RUN_EVENT_TYPES = [
  "RunStarted",
  "RunEnded",
  "ModelCallStarted",
  "ModelCallMetered",
  "ModelCallFailed",
] as const;

/** Reads the run and call events in one query and folds them. Failures are the caller's to seal. */
export const suggestedBudgets = (db: DbShape) =>
  Effect.map(
    db
      .select({ type: events.type, payload: events.payload })
      .from(events)
      .where(inArray(events.type, [...RUN_EVENT_TYPES]))
      .orderBy(asc(events.position)),
    suggestedBudgetsOf,
  );
