/**
 * The `HandOff` out message (story 18): the job was left to a person. The submitter and finance read it, so it names
 * the job only: why it was handed off would tell finance which path the job took (AD-16). The trigger is in the trace.
 */
import { Schema } from "effect";
import { JobId } from "../../ids.js";

export const HandOff = Schema.TaggedStruct("HandOff", { jobId: JobId });
export type HandOff = typeof HandOff.Type;
