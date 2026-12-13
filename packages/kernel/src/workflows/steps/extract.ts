/**
 * Walk step 3, `extract/<level>` (story 16, REQ-103, REQ-104): one run under the pack's extraction identity. Its input
 * is the pack's `extractionInput` (ids and the budget limit, never bytes); the images reach the gateway by id. The
 * bundle version (the context's, else the live one) and the budget limit are read here and recorded in `RunStarted`.
 *
 * At the teacher level the step first appends `PassedUp{step, trigger}`, with the failing step and the trigger the
 * student's field check handed in.
 */
import { RunId } from "@kernel/domain/ids";
import type { DomainPack } from "@kernel/domain/pack";
import type { Level } from "@kernel/domain/vocabulary";
import { Effect, Schema } from "effect";
import { Gateway } from "../../gateway/Gateway.js";
import { Settings } from "../../settings/Settings.js";
import {
  budgetLimitOf,
  type FailureTrigger,
  findEvent,
  jobReceived,
  ownEvents,
  passUp,
  triggerOf,
  type WalkContext,
  type WalkStepName,
} from "./context.js";

export const extractStep = (level: Level) => `extract/${level}` as const;

/** How the run ended, by tag. */
export const RunEndingTag = Schema.Literals(["Proposed", "StoppedOnBudget", "MalformedOutput", "CallFailed"]);
export type RunEndingTag = typeof RunEndingTag.Type;

/** The step's result: the run's id and how it ended. */
export const ExtractResult = Schema.Struct({ runId: RunId, ending: RunEndingTag });
export type ExtractResult = typeof ExtractResult.Type;

/** Why a teacher-level extraction runs: the student step that failed and its trigger. */
export interface PassUpCause {
  readonly failedStep: WalkStepName;
  readonly trigger: FailureTrigger;
}

export const extract = (pack: DomainPack, ctx: WalkContext, level: Level, cause?: PassUpCause) =>
  Effect.gen(function* () {
    const step = extractStep(level);
    if (cause !== undefined) yield* passUp(ctx, step, cause.failedStep, triggerOf(cause.trigger));
    const own = yield* ownEvents(ctx, step);
    const ended = findEvent(own, "RunEnded");
    if (ended !== undefined) {
      return { runId: ended.runId, ending: ended.ending._tag } satisfies ExtractResult;
    }
    const received = yield* jobReceived(ctx);
    // A run that started and never ended (a crash mid-run) is resumed with what its `RunStarted` recorded: the gateway
    // keeps that event and its run id, so the bundle version and the input are not read again.
    const started = findEvent(own, "RunStarted");
    const settings = yield* Settings;
    const bundleVersionId =
      started?.bundleVersionId ??
      // The context's bundle version serves student-level runs only; a teacher-level run renders from the live one.
      (level === "student" ? ctx.bundleVersionId : undefined) ??
      (yield* settings.liveBundle).bundleVersionId;
    const input =
      started !== undefined
        ? started.input
        : pack.extractionInput({
            jobId: ctx.jobId,
            item: received.event.item,
            budgetLimit: yield* budgetLimitOf(pack.schemas.extraction.name),
          });
    const gateway = yield* Gateway;
    const result = yield* gateway.run({
      identity: "extraction",
      input,
      images: pack.recordImages(received.event.item),
      level,
      purpose: ctx.purpose,
      subject: { _tag: "Job", jobId: ctx.jobId },
      step,
      bundleVersionId,
      key: { executionId: ctx.executionId, stepName: step },
    });
    return { runId: result.runId, ending: result.ending._tag } satisfies ExtractResult;
  });
