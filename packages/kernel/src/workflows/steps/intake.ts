/**
 * Walk step 2, `intake` (story 16, REQ-102, REQ-119): one scoring-model call, is the image a legible item? Below the
 * intake threshold the job is rejected by rule, "unreadable". The threshold read is recorded in `IntakeChecked`. A
 * scoring call that fails after its retries, or answers out of range, hands the job off (`ScoringFailed`).
 */
import type { IntakeChecked } from "@kernel/domain/events/walk";
import type { DomainPack } from "@kernel/domain/pack";
import { Effect, Schema } from "effect";
import { Gateway } from "../../gateway/Gateway.js";
import { Settings } from "../../settings/Settings.js";
import { imageOf, intakeDefinition } from "../scoring.js";
import { appendKeyed, findEvent, handOff, issueByRule, jobReceived, ownEvents, type WalkContext } from "./context.js";

export const intakeStep = "intake";

export const IntakeResult = Schema.Literals(["passed", "rejected", "handed-off"]);
export type IntakeResult = typeof IntakeResult.Type;

export const intake = (pack: DomainPack, ctx: WalkContext, rejection: string) =>
  Effect.gen(function* () {
    const own = yield* ownEvents(ctx, intakeStep);
    if (findEvent(own, "HandedOff") !== undefined) return "handed-off" as const;
    let checked: IntakeChecked | undefined = findEvent(own, "IntakeChecked");
    if (checked === undefined) {
      const { intakeThreshold } = yield* (yield* Settings).values;
      const received = yield* jobReceived(ctx);
      const gateway = yield* Gateway;
      const scored = yield* gateway
        .score({
          subject: { _tag: "Job", jobId: ctx.jobId },
          step: intakeStep,
          purpose: ctx.purpose,
          definition: intakeDefinition,
          images: pack.recordImages(received.event.item).slice(0, 1),
          input: (images) => ({ image: imageOf(images) }),
          key: { executionId: ctx.executionId, stepName: intakeStep },
        })
        .pipe(Effect.catchTag(["ScoringFailed", "ScoringOutputInvalid"], () => Effect.succeed(undefined)));
      if (scored === undefined) {
        yield* handOff(ctx, intakeStep, { _tag: "ScoringFailed" });
        return "handed-off" as const;
      }
      const probability = scored.answers.legible.probability;
      const event: IntakeChecked = {
        _tag: "IntakeChecked",
        jobId: ctx.jobId,
        probability,
        threshold: intakeThreshold,
        passed: probability >= intakeThreshold,
      };
      checked = (yield* appendKeyed(ctx, intakeStep, event)).stored.event as IntakeChecked;
    }
    if (checked.passed) return "passed" as const;
    yield* issueByRule(pack, ctx, intakeStep, { rejection, reason: "unreadable", rule: "unreadable" });
    return "rejected" as const;
  });
