/**
 * What every step of the walk shares (story 16, AD-5): the walk's context, the step's own events in the record, the
 * keyed append, and the two counted appends (pass-up, hand-off).
 *
 * A step body can run twice (an interrupt re-run, or a second engine build after a crash), so each step first reads
 * its own events: those stored under the logical key (execution id, step name). An append under that key is ignored
 * when it is a repeat, so a step re-issues the appends it still needs and Record stores only the missing ones.
 */
import { decisionIssuedOf, type HandedOff, type PassedUp, type Trigger } from "@kernel/domain/events/walk";
import type { BundleVersionId, JobId, MemoryVersionId } from "@kernel/domain/ids";
import type { DomainPack } from "@kernel/domain/pack";
import type { Level, Purpose, StepName } from "@kernel/domain/vocabulary";
import { handOffsTotal, passUpsTotal } from "@kernel/observability/metrics/kernel";
import { Effect, Metric, Schema } from "effect";
import type { PackEvent, StoredEvent } from "../../record/projection.js";
import { Record } from "../../record/Record.js";
import { Settings } from "../../settings/Settings.js";

/** What every step of one walk is a function of. Ids and tags only. */
export interface WalkContext {
  readonly jobId: JobId;
  /** The workflow execution: with the step name, the logical key of every event the step appends (AD-5 rule 5). */
  readonly executionId: string;
  readonly purpose: Purpose;
  /** The bundle version that serves student-level runs. Absent: the live one, read inside the step and recorded. */
  readonly bundleVersionId?: BundleVersionId;
  /**
   * The memory version whose precedents the decision runs read. Absent: the one the serving bundle version pins
   * (AD-12). `replay@1` (story 49) may name another.
   */
  readonly memoryVersionId?: MemoryVersionId;
}

/**
 * Why a check failed, as a step result carries it: a tag only (INV-5). `CheckFailed` is the field check's own failure;
 * the others are how a run ended without a proposal (REQ-265).
 */
export const FailureTrigger = Schema.Literals(["CheckFailed", "StoppedOnBudget", "MalformedOutput", "CallFailed"]);
export type FailureTrigger = typeof FailureTrigger.Type;

/** The step names of the walk, steps 1 to 8 and the shadow run, in walk order. Frozen with the workflow's name. */
export const walkStepNames = [
  "entry",
  "intake",
  "extract/student",
  "field-check/student",
  "extract/teacher",
  "field-check/teacher",
  "kind",
  "level",
  "decide/student",
  "reason-check/student",
  "decide/teacher",
  "reason-check/teacher",
  "exit",
  "shadow/decide",
] as const;

/** A step name of the walk, as a step result may carry it: a tag. */
export const WalkStepName = Schema.Literals(walkStepNames);
export type WalkStepName = typeof WalkStepName.Type;

/** The name the walk gives its own field check in `CheckFailed`. */
export const fieldCheckName = "field-check";

/** The recorded trigger of a failure tag. For the field check only: a reason check names its own failed check. */
export const triggerOf = (tag: FailureTrigger): Trigger =>
  tag === "CheckFailed" ? { _tag: "CheckFailed", check: fieldCheckName } : { _tag: tag };

/** The job has no `JobReceived` in the record: the walk was started for a job the Inbox never accepted. */
export class JobNotReceived extends Schema.TaggedError<JobNotReceived>()("JobNotReceived", {}) {}

/** A step's input is missing from the record: the run an earlier step reported has no end event or no proposal. */
export class RunNotRecorded extends Schema.TaggedError<RunNotRecorded>()("RunNotRecorded", {}) {}

/** An event the walk built from a pack's result does not decode against its Schema. Nothing was stored. */
export class PackResultInvalid extends Schema.TaggedError<PackResultInvalid>()("PackResultInvalid", {}) {}

/** The events the step appended in this execution, in append order: call events included. */
export const ownEvents = (ctx: WalkContext, stepName: StepName) =>
  Effect.gen(function* () {
    const record = yield* Record;
    const stored = yield* record.eventsOfJob(ctx.jobId);
    return stored.filter((s) => s.executionId === ctx.executionId && s.stepName === stepName);
  });

/** The first event of `type` among `events`, narrowed to that member. */
export const findEvent = <T extends string>(
  events: ReadonlyArray<StoredEvent>,
  type: T,
): Extract<PackEvent, { readonly _tag: T }> | undefined =>
  events.find((s) => s.type === type)?.event as Extract<PackEvent, { readonly _tag: T }> | undefined;

/** The job's `JobReceived` and its append position. */
export const jobReceived = (ctx: WalkContext) =>
  Effect.gen(function* () {
    const record = yield* Record;
    const stored = (yield* record.eventsOfJob(ctx.jobId)).find((s) => s.type === "JobReceived");
    if (stored === undefined || stored.event._tag !== "JobReceived") return yield* new JobNotReceived();
    return { event: stored.event, position: stored.position };
  });

/** Appends `event` under the step's logical key. A repeat stores nothing and answers with the first event. */
export const appendKeyed = (ctx: WalkContext, stepName: StepName, event: unknown) =>
  Effect.gen(function* () {
    const record = yield* Record;
    // A documented narrowing: Record validates the event against the pack's events before storing it.
    return yield* record.append({
      event: event as PackEvent,
      jobId: ctx.jobId,
      key: { executionId: ctx.executionId, stepName },
    });
  });

/**
 * Appends an outcome (`DecisionIssued`, `HandedOff`) under the step's logical key, through `appendOutcome`: a repeat
 * stores nothing and answers with the first event; when the job already holds another outcome it fails
 * `OutcomeExists` (story 92, AD-4).
 */
export const appendOutcomeKeyed = (ctx: WalkContext, stepName: StepName, event: unknown) =>
  Effect.gen(function* () {
    const record = yield* Record;
    // A documented narrowing: Record validates the event against the pack's events before storing it.
    return yield* record.appendOutcome({
      event: event as PackEvent,
      jobId: ctx.jobId,
      key: { executionId: ctx.executionId, stepName },
    });
  });

/**
 * Appends `HandedOff{trigger}` under the step's key; counts it only when this call stored it. When the job already
 * holds an outcome (`OutcomeExists`), it ends quietly: nothing stored, nothing counted.
 */
export const handOff = (ctx: WalkContext, stepName: StepName, trigger: Trigger) =>
  Effect.gen(function* () {
    const event: HandedOff = { _tag: "HandedOff", jobId: ctx.jobId, trigger };
    const { appended } = yield* appendOutcomeKeyed(ctx, stepName, event);
    if (appended) yield* Metric.update(handOffsTotal, 1);
  }).pipe(Effect.catchTag("OutcomeExists", () => Effect.void));

/** Appends `PassedUp{step, trigger}` under the step's key; counts it only when this call stored it. */
export const passUp = (ctx: WalkContext, stepName: StepName, failedStep: StepName, trigger: Trigger) =>
  Effect.gen(function* () {
    const event: PassedUp = { _tag: "PassedUp", jobId: ctx.jobId, step: failedStep, trigger };
    const { appended } = yield* appendKeyed(ctx, stepName, event);
    if (appended) yield* Metric.update(passUpsTotal, 1);
  });

/**
 * Appends a decision issued by a named kernel rule, with the pack's rule outcome (a duplicate, an unreadable image).
 * When the job already holds an outcome (`OutcomeExists`), it ends quietly.
 */
export const issueByRule = (
  pack: DomainPack,
  ctx: WalkContext,
  stepName: StepName,
  a: { readonly rejection: string; readonly reason: string; readonly rule: string },
) =>
  Effect.gen(function* () {
    const event = yield* Schema.decodeUnknownEffect(decisionIssuedOf(pack))({
      _tag: "DecisionIssued",
      jobId: ctx.jobId,
      outcome: a.rejection,
      reason: a.reason,
      provisional: true,
      by: { _tag: "Rule", rule: a.rule },
    }).pipe(Effect.mapError(() => new PackResultInvalid()));
    yield* appendOutcomeKeyed(ctx, stepName, event).pipe(Effect.catchTag("OutcomeExists", () => Effect.void));
  });

/** An identity's run budget in micro-USD: its own, else the default. Read inside a step; `RunStarted` records it. */
export const budgetLimitOf = (identity: string) =>
  Effect.gen(function* () {
    const { runBudgets } = yield* (yield* Settings).values;
    return runBudgets.byIdentity[identity] ?? runBudgets.defaultMicroUsd;
  });

/** The fields the extraction at `level` proposed: the ones that passed the field check when `level` is the passing one. */
export const proposedFields = (ctx: WalkContext, level: Level) =>
  Effect.gen(function* () {
    const ended = findEvent(yield* ownEvents(ctx, `extract/${level}`), "RunEnded");
    if (ended?.ending._tag !== "Proposed") return yield* new RunNotRecorded();
    return ended.ending.proposal;
  });
