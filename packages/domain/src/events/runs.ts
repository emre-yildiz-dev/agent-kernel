/**
 * Run and model-call events (story 4; written by the gateway, stories 14 and 15). A run is one agent identity serving
 * one workflow step: `RunStarted` to `RunEnded`. A model call is metered before and after the provider answers.
 */
import { Schema } from "effect";
import { BundleVersionId, CallId, DistillationId, JobId, QuestionId, RunId } from "../ids.js";
import { Money, TokenCount } from "../numbers.js";
import type { DomainPack } from "../pack.js";
import { DistillerInput, DistillerProposal, Interpretation, InterpretingInput, PlanningInput } from "../proposals.js";
import { PlannedQuery } from "../query.js";
import { Level, ModelReference, Purpose, StepName } from "../vocabulary.js";

/** What a run or call serves: a job, a question or a distillation. */
export const Subject = Schema.TaggedUnion({
  Job: { jobId: JobId },
  Question: { questionId: QuestionId },
  Distillation: { distillationId: DistillationId },
});
export type Subject = typeof Subject.Type;

/** The fields every `RunStarted` carries, whatever the identity. */
const startedFields = {
  runId: RunId,
  subject: Subject,
  step: StepName,
  level: Level,
  purpose: Purpose,
  bundleVersionId: Schema.optionalKey(BundleVersionId),
};

/** The fields every `RunEnded` carries, whatever the identity. */
const endedFields = { runId: RunId, level: Level, purpose: Purpose };

/** How a run ended: with a proposal of the identity's own Schema, or without one. */
const endingOf = <Proposal extends Schema.Top>(proposal: Proposal) =>
  Schema.TaggedUnion({
    Proposed: { proposal },
    StoppedOnBudget: {},
    MalformedOutput: {},
    CallFailed: {},
  });

/** The analyst's two inputs, told apart by their tags. */
const AnalystInput = Schema.Union([PlanningInput, InterpretingInput]);
/** The analyst's two proposals: a planned query or an interpretation. */
const AnalystProposal = Schema.Union([PlannedQuery, Interpretation]);

/**
 * A run starts: one member per identity, so that the identity's name decides which input Schema applies. Two packs'
 * inputs may share keys; a value is read under the identity it names.
 */
export const runStartedOf = <P extends DomainPack>(pack: P) => {
  const extraction: P["schemas"]["extraction"] = pack.schemas.extraction;
  const decision: P["schemas"]["decision"] = pack.schemas.decision;
  const extractionName: P["schemas"]["extraction"]["name"] = extraction.name;
  const decisionName: P["schemas"]["decision"]["name"] = decision.name;
  const extractionInput: P["schemas"]["extraction"]["input"] = extraction.input;
  const decisionInput: P["schemas"]["decision"]["input"] = decision.input;
  return Schema.Union([
    Schema.TaggedStruct("RunStarted", {
      ...startedFields,
      identity: Schema.Literal(extractionName),
      input: extractionInput,
    }),
    Schema.TaggedStruct("RunStarted", {
      ...startedFields,
      identity: Schema.Literal(decisionName),
      input: decisionInput,
    }),
    Schema.TaggedStruct("RunStarted", {
      ...startedFields,
      identity: Schema.Literal("distiller"),
      input: DistillerInput,
    }),
    Schema.TaggedStruct("RunStarted", { ...startedFields, identity: Schema.Literal("analyst"), input: AnalystInput }),
  ]);
};

/** A run ends: one member per identity, so that the identity's name decides which proposal Schema applies. */
export const runEndedOf = <P extends DomainPack>(pack: P) => {
  const extraction: P["schemas"]["extraction"] = pack.schemas.extraction;
  const decision: P["schemas"]["decision"] = pack.schemas.decision;
  const extractionName: P["schemas"]["extraction"]["name"] = extraction.name;
  const decisionName: P["schemas"]["decision"]["name"] = decision.name;
  const extractionProposal: P["schemas"]["extraction"]["proposal"] = extraction.proposal;
  const decisionProposal: P["schemas"]["decision"]["proposal"] = decision.proposal;
  return Schema.Union([
    Schema.TaggedStruct("RunEnded", {
      ...endedFields,
      identity: Schema.Literal(extractionName),
      ending: endingOf(extractionProposal),
    }),
    Schema.TaggedStruct("RunEnded", {
      ...endedFields,
      identity: Schema.Literal(decisionName),
      ending: endingOf(decisionProposal),
    }),
    Schema.TaggedStruct("RunEnded", {
      ...endedFields,
      identity: Schema.Literal("distiller"),
      ending: endingOf(DistillerProposal),
    }),
    Schema.TaggedStruct("RunEnded", {
      ...endedFields,
      identity: Schema.Literal("analyst"),
      ending: endingOf(AnalystProposal),
    }),
  ]);
};

export const ModelCallStarted = Schema.TaggedStruct("ModelCallStarted", {
  callId: CallId,
  subject: Subject,
  runId: Schema.optionalKey(RunId),
  step: StepName,
  purpose: Purpose,
  model: ModelReference,
  /** A scoring-model call rather than a language-model call. */
  scoring: Schema.Boolean,
});
export type ModelCallStarted = typeof ModelCallStarted.Type;

export const ModelCallMetered = Schema.TaggedStruct("ModelCallMetered", {
  callId: CallId,
  purpose: Purpose,
  inputTokens: Schema.optionalKey(TokenCount),
  outputTokens: Schema.optionalKey(TokenCount),
  cost: Schema.optionalKey(Money),
  providerReported: Schema.Boolean,
});
export type ModelCallMetered = typeof ModelCallMetered.Type;

export const ModelCallFailed = Schema.TaggedStruct("ModelCallFailed", {
  callId: CallId,
  purpose: Purpose,
  failure: Schema.Literals(["timeout", "transient", "provider", "daily-cap", "over-budget"]),
});
export type ModelCallFailed = typeof ModelCallFailed.Type;

export const runEventsOf = <P extends DomainPack>(pack: P) =>
  [runStartedOf(pack), runEndedOf(pack), ModelCallStarted, ModelCallMetered, ModelCallFailed] as const;
