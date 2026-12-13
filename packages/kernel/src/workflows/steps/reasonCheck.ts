/**
 * Walk step 7, `reason-check/<level>` (story 17, REQ-110, REQ-111, REQ-115, REQ-265): the pack's reason check of the
 * decision run's proposal against the verified fields and the job's policy. `ReasonChecked` is decoded against its
 * Schema before it is appended.
 *
 * A run that did not propose is not checked: no `ReasonChecked`; the trigger is how the run ended and the failed step
 * is `decide/<level>` (REQ-265). A failed check's trigger is `CheckFailed{check}` with the pack's first failed check,
 * the failed step `reason-check/<level>`. A failure at the student level appends `PassedUp` here (the walk table puts
 * it in step 7) and the teacher decides next; at the teacher level it appends `HandedOff{trigger}`.
 */
import { ReasonChecked, type Trigger } from "@kernel/domain/events/walk";
import type { DecisionFields, DomainPack } from "@kernel/domain/pack";
import type { Level } from "@kernel/domain/vocabulary";
import { Effect, Schema } from "effect";
import { Settings } from "../../settings/Settings.js";
import {
  appendKeyed,
  findEvent,
  handOff,
  jobReceived,
  ownEvents,
  PackResultInvalid,
  passUp,
  proposedFields,
  RunNotRecorded,
  type WalkContext,
} from "./context.js";
import { type DecideResult, decideStep } from "./decide.js";

export const reasonCheckStep = (level: Level) => `reason-check/${level}` as const;

/** Passed; failed at the student level (passed up); or handed off at the teacher level. Tags only (INV-5). */
export const ReasonCheckResult = Schema.Literals(["Passed", "Failed", "HandedOff"]);
export type ReasonCheckResult = typeof ReasonCheckResult.Type;

/** The trigger of a failed reason check: its first failed check, by the pack's name. */
const checkFailed = (checked: ReasonChecked): Trigger => ({
  _tag: "CheckFailed",
  check: checked.checks.find((c) => !c.passed)?.check ?? "reason-check",
});

export const reasonCheck = (
  pack: DomainPack,
  ctx: WalkContext,
  level: Level,
  fieldsLevel: Level,
  decided: DecideResult,
) =>
  Effect.gen(function* () {
    const step = reasonCheckStep(level);

    /** A failed check or a run without a proposal: a pass-up from the student, a hand-off from the teacher. */
    const fail = (trigger: Trigger, failedStep: string) =>
      Effect.gen(function* () {
        if (level === "student") {
          yield* passUp(ctx, step, failedStep, trigger);
          return "Failed" as const;
        }
        yield* handOff(ctx, step, trigger);
        return "HandedOff" as const;
      });

    const own = yield* ownEvents(ctx, step);
    if (findEvent(own, "HandedOff") !== undefined) return "HandedOff" as const;
    if (findEvent(own, "PassedUp") !== undefined) return "Failed" as const;
    let checked: ReasonChecked | undefined = findEvent(own, "ReasonChecked");
    if (checked === undefined) {
      if (decided.ending !== "Proposed") return yield* fail({ _tag: decided.ending }, decideStep(level));
      const ended = findEvent(yield* ownEvents(ctx, decideStep(level)), "RunEnded");
      if (ended?.ending._tag !== "Proposed") return yield* new RunNotRecorded();
      const received = yield* jobReceived(ctx);
      const policy = yield* (yield* Settings).policyVersion(received.event.policyVersionId);
      const result = pack.reasonCheck({
        fields: yield* proposedFields(ctx, fieldsLevel),
        policy: policy.policy,
        // A documented narrowing: the record decoded the proposal against the pack's decision proposal Schema.
        proposal: ended.ending.proposal as DecisionFields,
      });
      const event = yield* Schema.decodeUnknownEffect(ReasonChecked)({
        _tag: "ReasonChecked",
        jobId: ctx.jobId,
        runId: decided.runId,
        level,
        checks: result.checks,
        passed: result.passed,
      }).pipe(Effect.mapError(() => new PackResultInvalid()));
      checked = (yield* appendKeyed(ctx, step, event)).stored.event as ReasonChecked;
    }
    if (checked.passed) return "Passed" as const;
    // Also the rerun after a crash between `ReasonChecked{passed: false}` and its pass-up or hand-off.
    return yield* fail(checkFailed(checked), step);
  });
