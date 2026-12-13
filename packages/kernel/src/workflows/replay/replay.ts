/**
 * `replay@1` (story 49, REQ-183 to REQ-186, REQ-287, REQ-288; AD-4, AD-5, AD-10, AD-12, AD-23): what a named student
 * bundle version would have done on one judged job. Built generically from a domain pack. Started by `promotion@1`
 * (story 50) and `distillation@1` (story 59), never from here; it waits on nothing.
 *
 * Payload: the caller (a promotion or a distillation, by id), the job, the named bundle version and, for a
 * distillation, a candidate memory version. Idempotency key: `<caller id>/<job id>/<bundle version id>`, so the same
 * replay started twice is one execution. Result: one of the pack's outcomes, or `would-pass-up`.
 *
 *   extract/student → field-check/student → kind → triggers → decide/student → end
 *
 * Every path ends in `end`, which appends the one keyed `ReplayEnded`. See `steps.ts` for what each step reads.
 *
 * `replayOf` returns the DEFINITION (`workflow`, which a caller may import to start and poll) and the HANDLER
 * (`layer`, which only the worker builds), with the step names in order.
 */
import { BundleVersionId, JobId, MemoryVersionId } from "@kernel/domain/ids";
import type { DomainPack } from "@kernel/domain/pack";
import { defineStep, defineWorkflow } from "@kernel/durable";
import { Effect, Schema } from "effect";
import { DecideResult, decideStep } from "../steps/decide.js";
import { ExtractResult, extract, extractStep } from "../steps/extract.js";
import {
  decide,
  type EndInput,
  end,
  endStep,
  fieldCheck,
  fieldCheckStudentStep,
  kind,
  kindStep,
  ReplayCaller,
  type ReplayContext,
  ReplayFieldCheckResult,
  ReplayKindResult,
  ReplayRoute,
  replayResultOf,
  replayStepNames,
  triggers,
  triggersStep,
  wouldPassUp,
} from "./steps.js";

export { ReplayCaller };

/** The workflow's name. Frozen once a database holds an execution. */
export const replayWorkflowName = "replay@1";

const callerIdOf = (caller: ReplayCaller): string =>
  caller._tag === "Promotion" ? caller.promotionId : caller.distillationId;

/** The replay of one job, as a function of the context. Runs inside a workflow execution only. */
const body = (pack: DomainPack, caller: ReplayCaller, ctx: ReplayContext) =>
  Effect.gen(function* () {
    const resultSchema = replayResultOf(pack);
    const ended = (input: EndInput) =>
      defineStep({ name: endStep, success: resultSchema, execute: end(pack, ctx, caller, input) });
    const passUp: EndInput = { _tag: "WouldPassUp" };

    const extracted = yield* defineStep({
      name: extractStep("student"),
      success: ExtractResult,
      execute: extract(pack, ctx, "student"),
    });
    if (extracted.ending !== "Proposed") return yield* ended(passUp);

    const checked = yield* defineStep({
      name: fieldCheckStudentStep,
      success: ReplayFieldCheckResult,
      execute: fieldCheck(pack, ctx),
    });
    if (checked !== "Passed") return yield* ended(passUp);

    const derived = yield* defineStep({ name: kindStep, success: ReplayKindResult, execute: kind(pack, ctx) });
    if (derived._tag !== "Derived") return yield* ended(passUp);

    const route = yield* defineStep({
      name: triggersStep,
      success: ReplayRoute,
      execute: triggers(pack, ctx, derived.kind),
    });
    if (route === wouldPassUp) return yield* ended(passUp);

    const decided = yield* defineStep({
      name: decideStep("student"),
      success: DecideResult,
      execute: decide(pack, ctx, derived.kind),
    });
    return yield* ended({ _tag: "Decided", ...decided });
  });

/**
 * Builds the replay of a pack: the workflow definition (`replay@1`; payload `{ caller, jobId, bundleVersionId,
 * memoryVersionId? }`; key `<caller id>/<job id>/<bundle version id>`), its handler layer, and its step names.
 */
export const replayOf = <P extends DomainPack>(pack: P) => {
  const workflow = defineWorkflow({
    name: replayWorkflowName,
    payload: {
      caller: ReplayCaller,
      jobId: JobId,
      bundleVersionId: BundleVersionId,
      memoryVersionId: Schema.optionalKey(MemoryVersionId),
    },
    idempotencyKey: ({ caller, jobId, bundleVersionId }) => `${callerIdOf(caller)}/${jobId}/${bundleVersionId}`,
    success: replayResultOf(pack),
  });
  const layer = workflow.layer(({ caller, jobId, bundleVersionId, memoryVersionId }, executionId) =>
    body(pack, caller, {
      jobId,
      executionId,
      purpose: "replay",
      bundleVersionId,
      ...(memoryVersionId === undefined ? {} : { memoryVersionId }),
    }),
  );
  return { workflow, layer, steps: replayStepNames } as const;
};
