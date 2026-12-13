/**
 * The `drill` export (story 18, capability map 9): a read-only story of the drill by working day: energy per decision,
 * the judged sample, the alarm, the demoted kinds, and the version that decided. Story 53 (REQ-559) adds the attempt of
 * the day's `DayClosed`, so the drill reports close attempts over HTTP. Story 56 (REQ-564 to REQ-567) adds the day's
 * decisions, the running totals since the signing day, the overturned jobs with their deciding version, and the count
 * of settings changes that needed a second operator. They are optional keys so a value built before them still decodes;
 * the export always sends them.
 */
import { Schema } from "effect";
import { BundleVersionId, JobId } from "../../../ids.js";
import { LabelledCount, Money } from "../../../numbers.js";
import { Kind, WorkingDay } from "../../../vocabulary.js";

export const DrillRow = Schema.Struct({
  workingDay: WorkingDay,
  /** Absent on a day without a priced decision (story 54). */
  energyPerDecision: Schema.optionalKey(Money),
  judged: LabelledCount,
  countedErrors: LabelledCount,
  alarm: Schema.Boolean,
  demoted: Schema.Array(Kind),
  bundleVersionId: Schema.optionalKey(BundleVersionId),
  /** The attempt of the day's `DayClosed` (by its payload's working day), labelled counted; absent while the day is not closed. */
  closeAttempt: Schema.optionalKey(LabelledCount),
  /** The decisions issued that day (REQ-564): the `live` decisions energy per decision divides by, labelled counted. */
  decisions: Schema.optionalKey(LabelledCount),
  /**
   * The judged sample and its counted errors summed from the signing day of the version live that day through this
   * day (REQ-565), labelled counted. Absent before the first signed promotion.
   */
  sinceSigning: Schema.optionalKey(Schema.Struct({ judged: LabelledCount, countedErrors: LabelledCount })),
});
export type DrillRow = typeof DrillRow.Type;

/** A job whose decision a finance verdict reversed (REQ-566), with the bundle version that decided it. */
export const OverturnedJob = Schema.Struct({
  jobId: JobId,
  /** The working day of its `DecisionReversed`. */
  workingDay: WorkingDay,
  /** The version its walk chose its level under; absent for a job decided by a kernel rule. */
  bundleVersionId: Schema.optionalKey(BundleVersionId),
});
export type OverturnedJob = typeof OverturnedJob.Type;

export const DrillExport = Schema.TaggedStruct("drill", {
  rows: Schema.Array(DrillRow),
  /** Every overturned job of the range, in record order (REQ-566). */
  overturned: Schema.optionalKey(Schema.Array(OverturnedJob)),
  /**
   * The settings changes that needed a second operator (REQ-567, AD-13), labelled counted: a change not applied at once
   * (proposed or confirmed) or one with a confirmer. The same rule as the drill command's `loosenedCount`.
   */
  secondOperatorChanges: Schema.optionalKey(LabelledCount),
});
export type DrillExport = typeof DrillExport.Type;
