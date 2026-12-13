/**
 * Day-close events (story 94, REQ-540; architecture 1.6.23). A day counts as closed only when its whole close has
 * completed, draw and alarm: the close marks it by appending `DayClosed` at its end, keyed per day. The day is the
 * payload's, the day that closed, never the stamp (INV-15): a day's close is stamped with a later day.
 */
import { Schema } from "effect";
import { WorkingDay } from "../vocabulary.js";

/** An attempt's number: 1 for the first close of a day, one more for each retry of a failed one. */
export const CloseAttempt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
export type CloseAttempt = typeof CloseAttempt.Type;

/** The day closed, and the attempt whose close completed it (story 94, REQ-550). */
export const DayClosed = Schema.TaggedStruct("DayClosed", { workingDay: WorkingDay, attempt: CloseAttempt });
export type DayClosed = typeof DayClosed.Type;

export const dayCloseEvents = [DayClosed] as const;
