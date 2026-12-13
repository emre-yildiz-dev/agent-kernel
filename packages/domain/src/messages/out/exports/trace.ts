/**
 * The `trace` export (story 18; extended by story 33): one job's events in order, with the route, triggers, runs,
 * calls and their cost. Each entry names its event by tag and carries the parts a screen shows; content stays in the
 * record (no item, input, proposal, extracted field or confidence).
 *
 * Story 33 added what the events already carry: a failed call's tag, each call's model, the level step's fired
 * triggers, the checks' scores, thresholds and results, a run's budget limit (the one field read from its recorded
 * input), the verdict's judge and form, a reversal's two outcomes; and, beside the entries, the job's summary and its
 * energy through the energy rule (story 29).
 *
 * Every number carries a trust label (REQ-033). A score, a threshold and a budget limit are the values the kernel
 * recorded and applied, exact, so they are labelled `counted`, as the intake score was since story 30.
 */
import { Schema } from "effect";
import { ModelCallFailed } from "../../../events/runs.js";
import { Trigger } from "../../../events/walk.js";
import {
  BundleVersionId,
  CallId,
  EventId,
  JobId,
  PolicyVersionId,
  PriceListVersionId,
  RunId,
  UserId,
} from "../../../ids.js";
import { LabelledCount, Money, TokenCount } from "../../../numbers.js";
import { type DomainPack, outcomeOf } from "../../../pack.js";
import { MeteredPurpose } from "../../../query.js";
import { IdentityName, Kind, Level, ModelReference, StepName, WorkingDay } from "../../../vocabulary.js";
import { LabelledScore } from "../closed.js";

/** Why a model call failed: a tag, never the provider's text (AD-18). */
export const CallFailure = ModelCallFailed.fields.failure;
export type CallFailure = typeof CallFailure.Type;

/** One scored field of a field check. */
export const FieldScore = Schema.Struct({ field: Schema.NonEmptyString, score: LabelledScore });
export type FieldScore = typeof FieldScore.Type;

/** One named check of a reason check. */
export const NamedCheck = Schema.Struct({ check: Schema.NonEmptyString, passed: Schema.Boolean });
export type NamedCheck = typeof NamedCheck.Type;

export const traceEntryOf = <P extends DomainPack>(pack: P) => {
  const verdictForm: P["schemas"]["verdictForm"] = pack.schemas.verdictForm;
  return Schema.Struct({
    eventId: EventId,
    at: Schema.DateTimeUtc,
    workingDay: WorkingDay,
    /** The event's tag, such as `LevelChosen`. */
    event: Schema.NonEmptyString,
    step: Schema.optionalKey(StepName),
    runId: Schema.optionalKey(RunId),
    callId: Schema.optionalKey(CallId),
    identity: Schema.optionalKey(IdentityName),
    level: Schema.optionalKey(Level),
    /** Never `question`: the catalogue holds no metering of that purpose (AD-21 rule 8). */
    purpose: Schema.optionalKey(MeteredPurpose),
    trigger: Schema.optionalKey(Trigger),
    score: Schema.optionalKey(LabelledScore),
    inputTokens: Schema.optionalKey(TokenCount),
    outputTokens: Schema.optionalKey(TokenCount),
    cost: Schema.optionalKey(Money),
    outcome: Schema.optionalKey(outcomeOf(pack)),
    reason: Schema.optionalKey(Schema.NonEmptyString),
    /** `ModelCallStarted`: the model the call was sent to. */
    model: Schema.optionalKey(ModelReference),
    /** `ModelCallFailed`: its tag. */
    failure: Schema.optionalKey(CallFailure),
    /** `RunStarted`: the run's budget limit in micro-USD, a setting read from the recorded input alone. */
    budgetLimit: Schema.optionalKey(LabelledCount),
    /** `LevelChosen`: the fixed triggers that fired (the ones that did not are not recorded). */
    triggers: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
    /** `LevelChosen`: whether the kind was earned by the live student version. */
    earned: Schema.optionalKey(Schema.Boolean),
    /** `LevelChosen`: whether a shadow run follows the exit. */
    shadow: Schema.optionalKey(Schema.Boolean),
    /** `LevelChosen`: the bundle version that served the job. */
    bundleVersionId: Schema.optionalKey(BundleVersionId),
    /** `FieldChecked`: each field's score. */
    scores: Schema.optionalKey(Schema.Array(FieldScore)),
    /** `IntakeChecked`, `FieldChecked`: the threshold a score had to reach, a setting. */
    threshold: Schema.optionalKey(LabelledScore),
    /** `IntakeChecked`, `FieldChecked`, `ReasonChecked`: the result. */
    passed: Schema.optionalKey(Schema.Boolean),
    /** `ReasonChecked`: each named check. */
    checks: Schema.optionalKey(Schema.Array(NamedCheck)),
    /** `VerdictReceived`: the judge's user id (names are not read). */
    judge: Schema.optionalKey(UserId),
    /** `VerdictReceived`: the judge's form, the kind seen and the reason (`outcome` holds the verdict). */
    verdictForm: Schema.optionalKey(verdictForm),
    /** `DecisionReversed`: the issued outcome; `judged` holds finance's. */
    issued: Schema.optionalKey(outcomeOf(pack)),
    judged: Schema.optionalKey(outcomeOf(pack)),
  });
};

/** What `JobReceived`, `KindDerived` and `LevelChosen` say of the job. */
export const TraceSummary = Schema.Struct({
  submitter: UserId,
  policyVersionId: PolicyVersionId,
  /** No kind while none was derived. */
  kind: Schema.optionalKey(Kind),
  /** No bundle version before a level was chosen. */
  bundleVersionId: Schema.optionalKey(BundleVersionId),
});
export type TraceSummary = typeof TraceSummary.Type;

/** A priced sum: `money.priceListVersionId` names the first price list, `priceListVersionIds` all when several. */
export const PricedSum = Schema.Struct({
  money: Money,
  priceListVersionIds: Schema.optionalKey(Schema.Array(PriceListVersionId)),
});
export type PricedSum = typeof PricedSum.Type;

/**
 * The job's energy through the energy rule (story 29), as the energy export computes it. A part whose sum names no
 * price list (no priced call) is absent, never zero. `unpricedCalls` counts the live and shadow calls without a
 * provider report, which are in none of the sums.
 */
export const TraceEnergy = Schema.Struct({
  live: Schema.optionalKey(PricedSum),
  shadow: Schema.optionalKey(PricedSum),
  replayShare: Schema.optionalKey(PricedSum),
  total: Schema.optionalKey(PricedSum),
  unpricedCalls: LabelledCount,
});
export type TraceEnergy = typeof TraceEnergy.Type;

export const traceExportOf = <P extends DomainPack>(pack: P) =>
  Schema.TaggedStruct("trace", {
    jobId: JobId,
    entries: Schema.Array(traceEntryOf(pack)),
    summary: Schema.optionalKey(TraceSummary),
    energy: Schema.optionalKey(TraceEnergy),
  });
