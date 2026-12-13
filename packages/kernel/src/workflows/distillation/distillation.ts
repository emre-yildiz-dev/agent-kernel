/**
 * `distillation@1` (story 59, REQ-219 to REQ-224, REQ-294, REQ-295, REQ-443, REQ-556, REQ-557; AD-4, AD-5, AD-11,
 * AD-12; H11): a layer at capacity is distilled, checked, replayed against a candidate, reviewed and archived.
 *
 * Payload: the distillation id. Idempotency key: the distillation id, so a distillation started twice is one execution
 * (REQ-295). Started by the Inbox when an approval is refused as `MemoryAtCapacity`, after `startDistillation`
 * appended `DistillationStarted` (or found the kind's open one).
 *
 *   distil → (abandon) → citation-check → (abandon) → cases → replay/start → (replay/poll/i → replay/check/i)*
 *          → replayed → (merge-review | rule-review) → commit
 *
 * The body re-runs from the top on resume; everything once-only is a keyed step (see `steps.ts`). It starts `replay@1`
 * with `{ discard: true }` and never awaits a replay: it polls the record between durable sleeps (INV-4). When a
 * replayed outcome changed it waits for finance's review, an approval completed with a review id only (AD-11);
 * otherwise the kernel rule `replay-unchanged` reviews. `commit` verifies the review and commits the merge. A step that
 * fails abandons the distillation as `step-failed`, so no distillation stays open.
 *
 * `distillation` and `mergeReview` are the DEFINITIONS (the Inbox starts and completes through them);
 * `distillationOf(replay)` is the HANDLER, which only the worker builds.
 */
import { DistillationId } from "@kernel/domain/ids";
import { NonNegativeInt } from "@kernel/domain/numbers";
import { defineApproval, defineStep, defineWorkflow, durableSleep } from "@kernel/durable";
import { Effect, Schema } from "effect";
import { type DistillationTuning, distillationTuning } from "./choices.js";
import {
  abandon,
  abandonStep,
  CasesResult,
  CitationResult,
  cases,
  casesStep,
  checkCitations,
  citationCheckStep,
  commit,
  commitStep,
  type DistillationContext,
  DistillationEnd,
  type DistillationReplayStarter,
  DistilResult,
  distil,
  distilStep,
  missingReplays,
  ReplayedResult,
  replayCheckStep,
  replayed,
  replayedStep,
  replayPollStep,
  replayStartStep,
  ruleReview,
  ruleReviewStep,
  startReplays,
  triggerOfEnding,
} from "./steps.js";

/** The workflow's name. Frozen once a database holds an execution. */
export const distillationWorkflowName = "distillation@1";

/** THE distillation's definition: payload the distillation id, keyed by it. */
export const distillation = defineWorkflow({
  name: distillationWorkflowName,
  payload: { distillationId: DistillationId },
  idempotencyKey: ({ distillationId }) => distillationId,
  success: DistillationEnd,
});

/** THE merge's review by a person: an approval completed with a review id (AD-11). Frozen with the workflow's name. */
export const mergeReview = defineApproval({ name: "merge-review" });

const body = (replay: DistillationReplayStarter, tuning: DistillationTuning, ctx: DistillationContext) =>
  Effect.gen(function* () {
    const abandoned = (trigger: Parameters<typeof abandon>[1]) =>
      defineStep({ name: abandonStep, success: DistillationEnd, execute: abandon(ctx, trigger) });

    const distilled = yield* defineStep({ name: distilStep, success: DistilResult, execute: distil(ctx) });
    if (distilled !== "Proposed") return yield* abandoned(triggerOfEnding(distilled));

    const cited = yield* defineStep({ name: citationCheckStep, success: CitationResult, execute: checkCitations(ctx) });
    if (cited === "Failed") return yield* abandoned("citation-failed");

    const chosen = yield* defineStep({ name: casesStep, success: CasesResult, execute: cases(ctx, tuning.caseLimit) });
    yield* defineStep({ name: replayStartStep, success: NonNegativeInt, execute: startReplays(replay, ctx, chosen) });
    if (chosen.jobIds.length > 0) {
      for (let i = 0; i < tuning.pollLimit; i++) {
        yield* durableSleep({ name: replayPollStep(i), duration: tuning.pollEvery });
        const missing = yield* defineStep({
          name: replayCheckStep(i),
          success: NonNegativeInt,
          execute: missingReplays(ctx, chosen),
        });
        if (missing === 0) break;
      }
    }
    const change = yield* defineStep({ name: replayedStep, success: ReplayedResult, execute: replayed(ctx, chosen) });

    if (change === "changed") {
      const reviewId = yield* mergeReview.await;
      return yield* defineStep({
        name: commitStep,
        success: DistillationEnd,
        execute: commit(ctx, reviewId, "person"),
      });
    }
    const reviewId = yield* defineStep({ name: ruleReviewStep, success: Schema.String, execute: ruleReview(ctx) });
    return yield* defineStep({ name: commitStep, success: DistillationEnd, execute: commit(ctx, reviewId, "rule") });
  });

/**
 * The handler of `distillation@1` over the replay definition it starts, with the tuning of `choices.ts` unless a test
 * hands its own. Requires the workflow engine, `Db`, Record, Calendar, Settings, Memory, the gateway and Reviews.
 */
export const distillationOf = (replay: DistillationReplayStarter, tuning: DistillationTuning = distillationTuning) =>
  distillation.layer(({ distillationId }, executionId) => {
    const ctx = { distillationId, executionId };
    // A step that fails ends the distillation as abandoned (`step-failed`), so the kind's distillation is never left
    // open: the next refusal at capacity starts a new one (REQ-224, REQ-294).
    return body(replay, tuning, ctx).pipe(
      Effect.catchTag("StepFailed", () =>
        defineStep({ name: abandonStep, success: DistillationEnd, execute: abandon(ctx, "step-failed") }),
      ),
    );
  });
