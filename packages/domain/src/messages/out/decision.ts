/**
 * The `Decision` out message (story 18): the pack's outcome with its reason, provisional until the payment run. The
 * submitter reads it.
 */
import { Schema } from "effect";
import { JobId } from "../../ids.js";
import { type DomainPack, outcomeOf } from "../../pack.js";

export const decisionOf = <P extends DomainPack>(pack: P) =>
  Schema.TaggedStruct("Decision", {
    jobId: JobId,
    outcome: outcomeOf(pack),
    reason: Schema.NonEmptyString,
    provisional: Schema.Literal(true),
  });
