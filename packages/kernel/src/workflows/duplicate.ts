/**
 * The duplicate lookup of walk step 1 (story 16, REQ-101, AD-22): the earliest earlier job with the same first image.
 * "Earlier" is the append order of `JobReceived`; the jobs projection gives each job's first image id. Read-only. The
 * `entry` step records the answer in `DuplicateChecked`, so a rerun never asks again.
 */
import { Db } from "@kernel/db/Db";
import { jobs } from "@kernel/db/schema/projection";
import { events } from "@kernel/db/schema/record";
import { type ImageId, JobId } from "@kernel/domain/ids";
import { and, asc, eq, lt, ne } from "drizzle-orm";
import { Effect } from "effect";
import { unavailable } from "../record/errors.js";

/**
 * The job whose `JobReceived` has the lowest position below `position` and whose first image is `imageId`, or
 * undefined. A database failure is `RecordUnavailable`, with its cause dropped.
 */
export const earlierJobWithImage = (a: {
  readonly jobId: JobId;
  readonly imageId: ImageId;
  readonly position: number;
}) =>
  unavailable(
    Effect.gen(function* () {
      const db = yield* Db;
      const rows = yield* db
        .select({ jobId: jobs.jobId })
        .from(jobs)
        .innerJoin(events, and(eq(events.jobId, jobs.jobId), eq(events.type, "JobReceived")))
        .where(and(eq(jobs.imageId, a.imageId), ne(jobs.jobId, a.jobId), lt(events.position, a.position)))
        .orderBy(asc(events.position))
        .limit(1);
      const first = rows[0];
      return first === undefined ? undefined : JobId.make(first.jobId);
    }),
  );
