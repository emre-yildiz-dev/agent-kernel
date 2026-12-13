/**
 * The jobs projection (story 13, AD-2): one row per job, folded from the walk's events. Append and rebuild share this
 * fold. The working day and the position come from the stored event, never from the Calendar.
 */
import { Db } from "@kernel/db/Db";
import { jobs } from "@kernel/db/schema/projection";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { Pack } from "../pack.js";
import { EventRefused, narrow, unavailable } from "./errors.js";
import type { Projection, StoredEvent } from "./projection.js";

/** A job's status in the projection. */
export type JobStatus = "open" | "decided" | "handed-off";

const update = (jobId: string, set: Partial<typeof jobs.$inferInsert>) =>
  Db.use((db) => db.update(jobs).set(set).where(eq(jobs.jobId, jobId)));

const apply = Effect.fnUntraced(function* (stored: StoredEvent) {
  const event = stored.event;
  const lastPosition = stored.position;
  switch (event._tag) {
    case "JobReceived": {
      const pack = yield* Pack;
      const imageId = pack.recordImages(event.item)[0];
      if (imageId === undefined) return yield* new EventRefused();
      const db = yield* Db;
      const status: JobStatus = "open";
      yield* db.insert(jobs).values({
        jobId: event.jobId,
        submitterId: event.submitter,
        imageId,
        receivedDay: stored.workingDay,
        status,
        lastPosition,
      });
      return;
    }
    case "KindDerived":
      yield* update(event.jobId, event.kind === undefined ? { lastPosition } : { kind: event.kind, lastPosition });
      return;
    case "LevelChosen":
      yield* update(event.jobId, { level: event.level, lastPosition });
      return;
    case "DecisionIssued": {
      const status: JobStatus = "decided";
      yield* update(event.jobId, {
        decision: event.outcome,
        decidedDay: stored.workingDay,
        status,
        ...(event.by._tag === "Run" ? { level: event.by.level } : {}),
        lastPosition,
      });
      return;
    }
    case "HandedOff": {
      const status: JobStatus = "handed-off";
      yield* update(event.jobId, { status, lastPosition });
      return;
    }
    default:
      return;
  }
});

export const jobsProjection: Projection = {
  name: "jobs",
  apply: (stored) => narrow(apply(stored)),
  clear: unavailable(Db.use((db) => db.delete(jobs))),
};
