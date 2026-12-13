/**
 * Queue events (story 4; written by story 39). The draw is recorded and never recomputed.
 */
import { Schema } from "effect";
import { JobId } from "../ids.js";
import { NonNegativeInt } from "../numbers.js";
import { Kind, WorkingDay } from "../vocabulary.js";

/**
 * Why a job is in the queue. Never shown to the judge (AD-16). `other-outcome`: an issued outcome other than the
 * counted error's `issued` outcome; the outcome set is the pack's.
 */
export const Stratum = Schema.Literals(["solo", "being-earned", "other-outcome", "teacher-decided", "golden"]);
export type Stratum = typeof Stratum.Type;

const Percent = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 }));

/**
 * Every changeable input the draw read, as it read them (REQ-525, AD-5 rule 2): the settings, the ladder's earned
 * kinds and, per earned kind, its judged count since it was earned and the sampling rate that count gave. A rerun
 * returns these as recorded and never reads them again.
 */
export const DrawInputs = Schema.Struct({
  queueCapacity: NonNegativeInt,
  mixedInPercent: Percent,
  burnIn: Schema.Struct({
    steps: Schema.Array(Schema.Struct({ untilJudged: NonNegativeInt, percent: Percent })),
    thenPercent: Percent,
  }),
  goldenSet: Schema.Array(Schema.Struct({ jobId: JobId, kind: Kind })),
  kindsBeingEarned: Schema.Array(Kind),
  earnedKinds: Schema.Array(Kind),
  rates: Schema.Array(Schema.Struct({ kind: Kind, judgedSinceEarned: NonNegativeInt, percent: Percent })),
});
export type DrawInputs = typeof DrawInputs.Type;

export const QueueDrawn = Schema.TaggedStruct("QueueDrawn", {
  workingDay: WorkingDay,
  items: Schema.Array(Schema.Struct({ jobId: JobId, stratum: Stratum })),
  /** How far the draw passed the queue capacity: non-zero only when the solo sample and its mix alone pass it. */
  excess: NonNegativeInt,
  /** What the draw read. Never in the finance-queue export (AD-16). */
  inputs: DrawInputs,
  /**
   * The record position the draw read up to (story 93, REQ-527): the next draw considers the decisions after it.
   * Never in the finance-queue export (AD-16).
   */
  recordPosition: NonNegativeInt,
});
export type QueueDrawn = typeof QueueDrawn.Type;

export const queueEvents = [QueueDrawn] as const;
