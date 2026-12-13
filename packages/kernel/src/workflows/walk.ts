/**
 * The walk, steps 1 to 8, the shadow run and step 10 (stories 16, 17 and 57, AD-4, AD-5, AD-23): a durable workflow built
 * generically from a domain pack. The receipt pack's walk is `receipt-job@1`; any pack's is named by `pack.workflow`.
 * Payload: the job id. Idempotency key: the job id, so one job id starts one execution however often the start is sent.
 *
 *   entry → intake → extract/student → field-check/student → [extract/teacher → field-check/teacher] → kind
 *     → level → decide/<level> → reason-check/<level> → [decide/teacher → reason-check/teacher] → exit
 *     → [propose-precedent, when the teacher decided] → [shadow/decide, when the job has a kind that is not earned]
 *
 * A failure at the teacher level (a field check or a reason check, or a run without a proposal) hands the job off
 * inside its step; the walk ends `handed-off`. The shadow run's result is never branched on.
 *
 * Each step is a `defineStep` with a frozen name; it appends through Record under the logical key (execution id, step
 * name), calls a model only through the gateway, and returns ids, counts and tags. Only branching happens between the
 * steps: every read of changeable state, every append and every counter is inside one.
 *
 * `walkOf` returns the DEFINITION (`workflow`, which the server may import to start and poll) and the HANDLER
 * (`layer`, which only the worker builds), with the step names in walk order.
 */
import { JobId } from "@kernel/domain/ids";
import type { DomainPack } from "@kernel/domain/pack";
import { defineStep, defineWorkflow } from "@kernel/durable";
import { Effect, Schema } from "effect";
import { type WalkContext, walkStepNames } from "./steps/context.js";
import { DecideResult, decide, decideStep, ShadowResult, shadow, shadowStep } from "./steps/decide.js";
import { EntryResult, entry, entryStep } from "./steps/entry.js";
import { ExitResult, exit, exitStep } from "./steps/exit.js";
import { ExtractResult, extract, extractStep } from "./steps/extract.js";
import { FieldCheckResult, fieldCheck, fieldCheckStep } from "./steps/fieldCheck.js";
import { IntakeResult, intake, intakeStep } from "./steps/intake.js";
import { KindResult, kind, kindStep } from "./steps/kind.js";
import { LevelResult, level, levelStep } from "./steps/level.js";
import { ProposePrecedentResult, proposePrecedent, proposePrecedentStep } from "./steps/proposePrecedent.js";
import { ReasonCheckResult, reasonCheck, reasonCheckStep } from "./steps/reasonCheck.js";

/** How the walk ends: rejected by a kernel rule, handed off to a person, or decided by a run. */
export const WalkEnd = Schema.Literals(["rejected", "handed-off", "decided"]);
export type WalkEnd = typeof WalkEnd.Type;

/**
 * THE one place the rule outcome is read: the outcome a kernel rule issues when it ends a job without a model (a
 * duplicate, an unreadable image). The pack names it (architecture 1.6.3); the walk takes no second source for it.
 */
const ruleOutcomeOf = <P extends DomainPack>(pack: P): P["ruleOutcome"] => pack.ruleOutcome;

/** The walk for one job, as a function of the context. Runs inside a workflow execution only. */
const body = (pack: DomainPack, rejection: string, ctx: WalkContext) =>
  Effect.gen(function* () {
    const entered = yield* defineStep({ name: entryStep, success: EntryResult, execute: entry(pack, ctx, rejection) });
    if (entered === "duplicate") return "rejected" as const;

    const intook = yield* defineStep({
      name: intakeStep,
      success: IntakeResult,
      execute: intake(pack, ctx, rejection),
    });
    if (intook === "rejected") return "rejected" as const;
    if (intook === "handed-off") return "handed-off" as const;

    let fieldsLevel: "student" | "teacher" = "student";
    const student = yield* defineStep({
      name: extractStep("student"),
      success: ExtractResult,
      execute: extract(pack, ctx, "student"),
    });
    let checked = yield* defineStep({
      name: fieldCheckStep("student"),
      success: FieldCheckResult,
      execute: fieldCheck(pack, ctx, "student", student),
    });
    if (checked._tag === "Failed") {
      fieldsLevel = "teacher";
      const cause = { failedStep: checked.failedStep, trigger: checked.trigger };
      const teacher = yield* defineStep({
        name: extractStep("teacher"),
        success: ExtractResult,
        execute: extract(pack, ctx, "teacher", cause),
      });
      checked = yield* defineStep({
        name: fieldCheckStep("teacher"),
        success: FieldCheckResult,
        execute: fieldCheck(pack, ctx, "teacher", teacher),
      });
    }
    // A teacher-level failure hands off inside its step; it never comes back as `Failed`.
    if (checked._tag !== "Passed") return "handed-off" as const;

    const derived = yield* defineStep({ name: kindStep, success: KindResult, execute: kind(pack, ctx, fieldsLevel) });
    if (derived === "handed-off") return "handed-off" as const;

    const chosen = yield* defineStep({
      name: levelStep,
      success: LevelResult,
      execute: level(pack, ctx, fieldsLevel),
    });
    let decidedLevel = chosen.level;
    const first = yield* defineStep({
      name: decideStep(chosen.level),
      success: DecideResult,
      execute: decide(pack, ctx, chosen.level, fieldsLevel),
    });
    let reasoned = yield* defineStep({
      name: reasonCheckStep(chosen.level),
      success: ReasonCheckResult,
      execute: reasonCheck(pack, ctx, chosen.level, fieldsLevel, first),
    });
    if (reasoned === "Failed") {
      // Only the student fails without handing off: its step appended the pass-up; the teacher decides.
      decidedLevel = "teacher";
      const teacher = yield* defineStep({
        name: decideStep("teacher"),
        success: DecideResult,
        execute: decide(pack, ctx, "teacher", fieldsLevel),
      });
      reasoned = yield* defineStep({
        name: reasonCheckStep("teacher"),
        success: ReasonCheckResult,
        execute: reasonCheck(pack, ctx, "teacher", fieldsLevel, teacher),
      });
    }
    if (reasoned !== "Passed") return "handed-off" as const;

    const exited = yield* defineStep({ name: exitStep, success: ExitResult, execute: exit(pack, ctx, decidedLevel) });
    // The watchdog's hand-off committed first (story 92): the job is handed off, and no shadow run follows.
    if (exited === "handed-off") return "handed-off" as const;
    // Step 10, before the shadow run so that a failed shadow step cannot lose the ruling: a ruling the teacher's
    // proposal carries becomes a precedent proposal. Its result changes nothing.
    if (decidedLevel === "teacher") {
      yield* defineStep({
        name: proposePrecedentStep,
        success: ProposePrecedentResult,
        execute: proposePrecedent(ctx),
      });
    }
    // The shadow run's output is recorded and never used: its result, a refusal included, changes nothing.
    if (chosen.shadow) {
      yield* defineStep({ name: shadowStep, success: ShadowResult, execute: shadow(pack, ctx, fieldsLevel) });
    }
    return "decided" as const;
  });

/**
 * Builds the walk of a pack: the workflow definition (name `pack.workflow`, payload `{ jobId }`, key the job id), its
 * handler layer, and its step names in walk order.
 */
export const walkOf = <P extends DomainPack>(pack: P) => {
  const workflow = defineWorkflow({
    name: pack.workflow,
    payload: { jobId: JobId },
    idempotencyKey: ({ jobId }) => jobId,
    success: WalkEnd,
  });
  const rejection = ruleOutcomeOf(pack);
  const layer = workflow.layer(({ jobId }, executionId) =>
    body(pack, rejection, { jobId, executionId, purpose: "live" }),
  );
  return { workflow, layer, steps: walkStepNames } as const;
};
