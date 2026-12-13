/**
 * The choices `distillation@1` makes that the architecture leaves to the PoC (story 59), each ONE named constant, so a
 * reader finds every one in this file. Pure: values only.
 */
import type { Duration } from "effect";

/** How `distillation@1` picks its replayed cases and polls for their results. */
export interface DistillationTuning {
  /** The most judged cases of the kind replayed against the candidate, newest verdict first. */
  readonly caseLimit: number;
  /** The durable sleep between two checks of the replays' results. */
  readonly pollEvery: Duration.Input;
  /** Checks before a missing result counts as a changed outcome. */
  readonly pollLimit: number;
}

/**
 * The defaults. 20 cases: as many as the layer holds originals, and a replay batch that finishes in well under a
 * minute at engine speed. Poll every 30 s (an in-memory sleep, at or under 60 s), 20 times: a replay still missing
 * after 10 minutes counts as a changed outcome, so a person reviews the merge.
 */
export const distillationTuning: DistillationTuning = { caseLimit: 20, pollEvery: "30 seconds", pollLimit: 20 };

/** The kernel rule that reviews a merge whose replays changed no outcome (AD-11): never the distiller run. */
export const replayUnchangedRule = "replay-unchanged";
