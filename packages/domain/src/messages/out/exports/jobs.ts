/**
 * The `jobs` export (story 18): the employee's thread of their own jobs, and the operator's list of jobs. Each row
 * names its images by id and carries the job's out message once there is one.
 */
import { Schema } from "effect";
import { ImageId, JobId } from "../../../ids.js";
import type { DomainPack } from "../../../pack.js";
import { WorkingDay } from "../../../vocabulary.js";
import { decisionOf } from "../decision.js";
import { HandOff } from "../handOff.js";

export const JobStatus = Schema.Literals(["open", "decided", "handed-off"]);
export type JobStatus = typeof JobStatus.Type;

export const jobsRowOf = <P extends DomainPack>(pack: P) =>
  Schema.Struct({
    jobId: JobId,
    at: Schema.DateTimeUtc,
    workingDay: WorkingDay,
    imageIds: Schema.Array(ImageId),
    status: JobStatus,
    decision: Schema.optionalKey(decisionOf(pack)),
    handOff: Schema.optionalKey(HandOff),
  });

export const jobsExportOf = <P extends DomainPack>(pack: P) =>
  Schema.TaggedStruct("jobs", { rows: Schema.Array(jobsRowOf(pack)) });
