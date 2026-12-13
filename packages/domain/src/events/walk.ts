/**
 * Events of the walk (story 4; written by stories 16 and 17): entry, intake, field check, kind, pass-up, level,
 * reason check, exit.
 */
import { Schema } from "effect";
import { BundleVersionId, JobId, PolicyVersionId, RunId, UserId } from "../ids.js";
import { Probability } from "../numbers.js";
import { type DomainPack, outcomeOf } from "../pack.js";
import { Kind, Level, StepName } from "../vocabulary.js";

/** Why a job passed up or was handed off. */
export const Trigger = Schema.TaggedUnion({
  CheckFailed: { check: Schema.NonEmptyString },
  StoppedOnBudget: {},
  MalformedOutput: {},
  CallFailed: {},
  ScoringFailed: {},
  DailyCap: {},
  Watchdog: {},
});
export type Trigger = typeof Trigger.Type;

/** The submitter is the principal that sent the `Job`. */
export const jobReceivedOf = <P extends DomainPack>(pack: P) => {
  const item: P["schemas"]["itemRecord"] = pack.schemas.itemRecord;
  return Schema.TaggedStruct("JobReceived", {
    jobId: JobId,
    item,
    submitter: UserId,
    policyVersionId: PolicyVersionId,
  });
};

export const DuplicateChecked = Schema.TaggedStruct("DuplicateChecked", {
  jobId: JobId,
  duplicateOf: Schema.optionalKey(JobId),
});
export type DuplicateChecked = typeof DuplicateChecked.Type;

export const IntakeChecked = Schema.TaggedStruct("IntakeChecked", {
  jobId: JobId,
  probability: Probability,
  threshold: Probability,
  passed: Schema.Boolean,
});
export type IntakeChecked = typeof IntakeChecked.Type;

export const FieldChecked = Schema.TaggedStruct("FieldChecked", {
  jobId: JobId,
  runId: RunId,
  level: Level,
  scores: Schema.Array(Schema.Struct({ field: Schema.NonEmptyString, probability: Probability })),
  threshold: Probability,
  passed: Schema.Boolean,
});
export type FieldChecked = typeof FieldChecked.Type;

/** No kind when the pack's kind function cannot derive one. `basis` names what each part was derived from. */
export const KindDerived = Schema.TaggedStruct("KindDerived", {
  jobId: JobId,
  kind: Schema.optionalKey(Kind),
  basis: Schema.Record(Schema.NonEmptyString, Schema.NonEmptyString),
});
export type KindDerived = typeof KindDerived.Type;

export const PassedUp = Schema.TaggedStruct("PassedUp", { jobId: JobId, step: StepName, trigger: Trigger });
export type PassedUp = typeof PassedUp.Type;

export const LevelChosen = Schema.TaggedStruct("LevelChosen", {
  jobId: JobId,
  level: Level,
  earned: Schema.Boolean,
  triggers: Schema.Array(Schema.NonEmptyString),
  shadow: Schema.Boolean,
  bundleVersionId: BundleVersionId,
});
export type LevelChosen = typeof LevelChosen.Type;

export const ReasonChecked = Schema.TaggedStruct("ReasonChecked", {
  jobId: JobId,
  runId: RunId,
  level: Level,
  checks: Schema.Array(Schema.Struct({ check: Schema.NonEmptyString, passed: Schema.Boolean })),
  passed: Schema.Boolean,
});
export type ReasonChecked = typeof ReasonChecked.Type;

/** Provisional until the payment run. Issued by a named rule or by a run. */
export const decisionIssuedOf = <P extends DomainPack>(pack: P) =>
  Schema.TaggedStruct("DecisionIssued", {
    jobId: JobId,
    outcome: outcomeOf(pack),
    reason: Schema.NonEmptyString,
    provisional: Schema.Literal(true),
    by: Schema.TaggedUnion({ Rule: { rule: Schema.NonEmptyString }, Run: { runId: RunId, level: Level } }),
  });

export const HandedOff = Schema.TaggedStruct("HandedOff", { jobId: JobId, trigger: Trigger });
export type HandedOff = typeof HandedOff.Type;

export const walkEventsOf = <P extends DomainPack>(pack: P) =>
  [
    jobReceivedOf(pack),
    DuplicateChecked,
    IntakeChecked,
    FieldChecked,
    KindDerived,
    PassedUp,
    LevelChosen,
    ReasonChecked,
    decisionIssuedOf(pack),
    HandedOff,
  ] as const;
