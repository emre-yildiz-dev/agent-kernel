/**
 * The `jobs` export (story 22, REQ-136): an employee's thread of their own jobs, and the operator's list of every job.
 * Each row comes from the job's events: `JobReceived` gives the time, the working day and the images (through the
 * pack's `recordImages`); `DecisionIssued` gives the `Decision`, `HandedOff` the `HandOff`; the status follows from
 * which of them the job has. Jobs are listed by `projection.jobs.submitter_id` (all of them for an operator), then
 * read from the record one by one: the PoC's scale.
 */
import { Db } from "@kernel/db/Db";
import { jobs } from "@kernel/db/schema/projection";
import type { Principal } from "@kernel/domain/api/session";
import type { HandedOff } from "@kernel/domain/events/walk";
import { JobId } from "@kernel/domain/ids";
import type { decisionOf } from "@kernel/domain/messages/out/decision";
import type { JobStatus, jobsExportOf } from "@kernel/domain/messages/out/exports/jobs";
import type { HandOff } from "@kernel/domain/messages/out/handOff";
import type { DomainPack } from "@kernel/domain/pack";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { Pack } from "../pack.js";
import { unavailable } from "../record/errors.js";
import type { StoredEvent } from "../record/projection.js";
import { Record } from "../record/Record.js";

export type DecisionMessage = ReturnType<typeof decisionOf<DomainPack>>["Type"];
export type JobsExport = ReturnType<typeof jobsExportOf<DomainPack>>["Type"];
type JobsRow = JobsExport["rows"][number];

/** The decided fields of `DecisionIssued`, as Record stores them. */
interface IssuedDecision {
  readonly _tag: "DecisionIssued";
  readonly jobId: JobId;
  readonly outcome: string;
  readonly reason: string;
}

/** A job's `JobReceived`, with what Record stamped it with. */
export const receivedOf = (stored: ReadonlyArray<StoredEvent>) => stored.find((s) => s.event._tag === "JobReceived");

/** The job's `Decision` out message, if it has one. */
export const decisionMessageOf = (stored: ReadonlyArray<StoredEvent>): DecisionMessage | undefined => {
  const issued = stored.find((s) => s.event._tag === "DecisionIssued")?.event as IssuedDecision | undefined;
  return issued === undefined
    ? undefined
    : { _tag: "Decision", jobId: issued.jobId, outcome: issued.outcome, reason: issued.reason, provisional: true };
};

/** The job's `HandOff` out message, if it has one. It names the job only (AD-16). */
export const handOffMessageOf = (stored: ReadonlyArray<StoredEvent>): HandOff | undefined => {
  const handed = stored.find((s) => s.event._tag === "HandedOff")?.event as HandedOff | undefined;
  return handed === undefined ? undefined : { _tag: "HandOff", jobId: handed.jobId };
};

/** One row of the export from a job's events, or undefined if the job has no `JobReceived`. */
const rowOf = (pack: DomainPack, stored: ReadonlyArray<StoredEvent>): JobsRow | undefined => {
  const received = receivedOf(stored);
  if (received === undefined || received.jobId === null) return undefined;
  const item = (received.event as { readonly item: unknown }).item;
  const decision = decisionMessageOf(stored);
  const handOff = handOffMessageOf(stored);
  const status: JobStatus = decision !== undefined ? "decided" : handOff !== undefined ? "handed-off" : "open";
  return {
    jobId: received.jobId,
    at: received.recordedAt,
    workingDay: received.workingDay,
    // A documented narrowing: the item was validated by the pack's `itemRecord` Schema when it was stored.
    imageIds: pack.recordImages(item as never),
    status,
    ...(decision === undefined ? {} : { decision }),
    ...(handOff === undefined ? {} : { handOff }),
  };
};

/** The `jobs` export for a principal: an employee's own jobs, or every job for an operator, oldest first. */
export const jobsExport = (principal: Principal) =>
  Effect.gen(function* () {
    const pack = yield* Pack;
    const record = yield* Record;
    const ids = yield* unavailable(
      Effect.gen(function* () {
        const db = yield* Db;
        const query = db.select({ jobId: jobs.jobId }).from(jobs);
        return yield* principal.role === "operator" ? query : query.where(eq(jobs.submitterId, principal.userId));
      }),
    );
    const read = yield* Effect.forEach(ids, ({ jobId }) => record.eventsOfJob(JobId.make(jobId)));
    const rows = read
      .flatMap((stored) => {
        const row = rowOf(pack, stored);
        const position = receivedOf(stored)?.position;
        return row === undefined || position === undefined ? [] : [{ row, position }];
      })
      .sort((a, b) => a.position - b.position)
      .map(({ row }) => row);
    const value: JobsExport = { _tag: "jobs", rows };
    return value;
  });
