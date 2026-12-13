/**
 * The `financeQueue` export (stories 18, 39 and 43, AD-16): the blind queue. A row names the job, its images by id,
 * the working day and the key of the choice set its verdict form offers, and nothing else: no outcome, reason, level,
 * confidence, stratum or field read from the item. Rows come in drawn order, strata interleaved and unmarked.
 *
 * - A day (story 43, REQ-553) is every working day that drew items: how many it drew and how many of those carry a
 *   verdict, both counted, and, when that day's draw passed the queue capacity, by how much (`excess`, counted);
 *   within the capacity the key is absent.
 * - A choice set (story 43, REQ-552) is what a verdict form on a row may choose from: the whole policy the job was
 *   received under and the pack's category list. Its `key` is the lower-case hex SHA-256 of the canonical JSON of the
 *   set's encoded `{ policy, categories }`: opaque, and equal for equal content. The export carries no policy version
 *   id or number, and the sets come sorted by key, so neither their order nor a key names a version.
 * - `closedThrough` (story 94, REQ-547): the latest working day whose close has completed (draw and alarm, its
 *   `DayClosed`), absent before the first close and never 0 as a placeholder; a day number reveals no decision.
 *
 * The form finance sends back is the `HumanVerdict` endpoint's Schema. The export, each row, each day and each choice
 * set refuse any key they do not name, so Outbox cannot leak one.
 */
import { Schema } from "effect";
import { ImageId, JobId } from "../../../ids.js";
import { LabelledCount } from "../../../numbers.js";
import type { DomainPack } from "../../../pack.js";
import { WorkingDay } from "../../../vocabulary.js";
import { closed, closedTagged } from "../closed.js";

/** A choice set's key: the SHA-256 of its content, 64 lower-case hex digits. Opaque to every reader. */
export const ChoicesKey = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
export type ChoicesKey = typeof ChoicesKey.Type;

export const FinanceQueueRow = closed({
  jobId: JobId,
  imageIds: Schema.NonEmptyArray(ImageId),
  workingDay: WorkingDay,
  /** The key of the choice set the row's verdict form offers. */
  choices: ChoicesKey,
});
export type FinanceQueueRow = typeof FinanceQueueRow.Type;

/** A working day that drew items: drawn and judged, counted, and by how much the draw passed the capacity. */
export const FinanceQueueDay = closed({
  workingDay: WorkingDay,
  drawn: LabelledCount,
  judged: LabelledCount,
  excess: Schema.optionalKey(LabelledCount),
});
export type FinanceQueueDay = typeof FinanceQueueDay.Type;

/** What a verdict form may choose from: a policy's whole content and the pack's categories, under its content key. */
export const financeQueueChoicesOf = <P extends DomainPack>(pack: P) => {
  const policy: P["schemas"]["policy"] = pack.schemas.policy;
  return closed({
    key: ChoicesKey,
    policy,
    categories: Schema.NonEmptyArray(Schema.NonEmptyString),
  });
};
export type FinanceQueueChoices = ReturnType<typeof financeQueueChoicesOf<DomainPack>>["Type"];

export const financeQueueExportOf = <P extends DomainPack>(pack: P) =>
  closedTagged("financeQueue", {
    rows: Schema.Array(FinanceQueueRow),
    days: Schema.Array(FinanceQueueDay),
    /** One per distinct content among the rows' policies, sorted by key. */
    choices: Schema.Array(financeQueueChoicesOf(pack)),
    /** The latest working day with a `DayClosed` (REQ-547). Absent before the first close. */
    closedThrough: Schema.optionalKey(WorkingDay),
  });
export type FinanceQueueExport = ReturnType<typeof financeQueueExportOf<DomainPack>>["Type"];
