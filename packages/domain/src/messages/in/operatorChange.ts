/**
 * The `OperatorChange` in message (story 4, AD-13): a settings change with its why. Variants: propose, confirm as
 * second person, publish a bundle, request a promotion, and, in simulation only, advance the working day. Who sent it
 * is the principal, never a payload field.
 */
import { Schema } from "effect";
import { BundleVersionId, JobId, MemoryVersionId, OperatorChangeId } from "../../ids.js";
import { type DomainPack, outcomeOf } from "../../pack.js";
import { ModelReference } from "../../vocabulary.js";

const why = Schema.NonEmptyString;

/** A bundle version's content: the student's model, its pinned memory, instructions, examples, the pack's values. */
export const bundleDraftOf = <P extends DomainPack>(pack: P) => {
  const values: P["schemas"]["bundleValues"] = pack.schemas.bundleValues;
  return Schema.Struct({
    model: ModelReference,
    memoryVersionId: MemoryVersionId,
    /** Identity name to instructions. */
    instructions: Schema.Record(Schema.NonEmptyString, Schema.NonEmptyString),
    examples: Schema.Array(Schema.Struct({ jobId: JobId, answer: outcomeOf(pack) })),
    values,
  });
};

export const Propose = Schema.TaggedStruct("Propose", {
  setting: Schema.NonEmptyString,
  value: Schema.Json,
  why,
});
export type Propose = typeof Propose.Type;

export const Confirm = Schema.TaggedStruct("Confirm", { changeId: OperatorChangeId, why });
export type Confirm = typeof Confirm.Type;

export const publishBundleOf = <P extends DomainPack>(pack: P) =>
  Schema.TaggedStruct("PublishBundle", { bundle: bundleDraftOf(pack), why });

export const RequestPromotion = Schema.TaggedStruct("RequestPromotion", { bundleVersionId: BundleVersionId, why });
export type RequestPromotion = typeof RequestPromotion.Type;

/** Simulation mode only. */
export const AdvanceWorkingDay = Schema.TaggedStruct("AdvanceWorkingDay", { why });
export type AdvanceWorkingDay = typeof AdvanceWorkingDay.Type;

export const operatorChangeOf = <P extends DomainPack>(pack: P) =>
  Schema.Union([Propose, Confirm, publishBundleOf(pack), RequestPromotion, AdvanceWorkingDay]);
