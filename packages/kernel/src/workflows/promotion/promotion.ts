/**
 * `promotion@1` (story 50, REQ-192 to REQ-197, REQ-289, REQ-389, REQ-390, REQ-519, REQ-539, REQ-543; AD-4, AD-5,
 * AD-11, AD-14; H20): a published student bundle version passes the gate per kind and waits for a signature.
 *
 * Payload: the promotion id and the version under the gate. Idempotency key: the promotion id, so a promotion started
 * twice is one execution (REQ-289). Started by the Inbox's `RequestPromotion`, after its `PromotionRequested`.
 *
 *   order → for each batch n: batch/n/start → (sleep batch/n/poll/i → batch/n/check/i)* → batch/n/gate
 *         → decide → gate/final → (signature) → commit
 *
 * The body re-runs from the top on resume; everything once-only is a keyed step (see `steps.ts`). It starts `replay@1`
 * with `{ discard: true }` and never awaits a replay: it polls the record between durable sleeps (INV-4). After each
 * batch the gate stops each kind whose answer is known; a replay of a stopped kind that ends later is recorded and not
 * counted (REQ-389, REQ-390). With no kind passed, or more passed kinds than the cap, it refuses and waits for
 * nothing. Otherwise it waits for the signature, an approval completed with a review id only (AD-11), then verifies the
 * review row and commits `PromotionSigned` with the `settings.promotions` row in one transaction.
 *
 * `promotion` and `promotionSignature` are the DEFINITIONS (the Inbox starts and completes through them);
 * `promotionOf(replay)` is the HANDLER, which only the worker builds.
 */
import { BundleVersionId, PromotionId } from "@kernel/domain/ids";
import { NonNegativeInt } from "@kernel/domain/numbers";
import { defineApproval, defineStep, defineWorkflow, durableSleep } from "@kernel/durable";
import { Effect } from "effect";
import type { replayOf } from "../replay/replay.js";
import { type PromotionTuning, promotionTuning } from "./choices.js";
import {
  batchJobs,
  batchSteps,
  commit,
  commitStep,
  DecideResult,
  decide,
  decideStep,
  finalGate,
  finalGateStep,
  gateBatch,
  type KindStatus,
  KindStatuses,
  missingOf,
  OrderResult,
  order,
  orderStep,
  type PromotionContext,
  PromotionEnd,
  type ReplayStarter,
  startBatch,
} from "./steps.js";

/** The workflow's name. Frozen once a database holds an execution. */
export const promotionWorkflowName = "promotion@1";

/** THE promotion's definition: payload the promotion id and the version, keyed by the promotion id. */
export const promotion = defineWorkflow({
  name: promotionWorkflowName,
  payload: { promotionId: PromotionId, bundleVersionId: BundleVersionId },
  idempotencyKey: ({ promotionId }) => promotionId,
  success: PromotionEnd,
});

/** THE signature: an approval completed with a review id (AD-11). Frozen with the workflow's name. */
export const promotionSignature = defineApproval({ name: "signature" });

/**
 * The replay definition the handler starts: `replay@1` of the pack the worker serves. Only its `execute` is read; a
 * pack's narrower result type makes the whole definition unassignable to the bare pack's.
 */
export type ReplayWorkflow = Pick<ReturnType<typeof replayOf>["workflow"], "execute">;

const body = (replay: ReplayStarter, tuning: PromotionTuning, ctx: PromotionContext) =>
  Effect.gen(function* () {
    const ordered = yield* defineStep({ name: orderStep, success: OrderResult, execute: order(ctx) });
    let statuses: ReadonlyArray<KindStatus> = ordered.kinds.map(
      (k): KindStatus => ({ kind: k.kind, status: "open", countedErrors: 0 }),
    );
    for (let n = 0; statuses.some((s) => s.status === "open"); n++) {
      const steps = batchSteps(n);
      const jobIds = batchJobs(ordered, statuses, n, tuning.batchSize);
      yield* defineStep({
        name: steps.start,
        success: NonNegativeInt,
        execute: startBatch(replay, ctx, ordered.liveVersion, jobIds),
      });
      for (let i = 0; i < tuning.pollLimit; i++) {
        yield* durableSleep({ name: steps.poll(i), duration: tuning.pollEvery });
        const missing = yield* defineStep({
          name: steps.check(i),
          success: NonNegativeInt,
          execute: missingOf(ctx, ordered.liveVersion, jobIds),
        });
        if (missing === 0) break;
      }
      statuses = yield* defineStep({
        name: steps.gate,
        success: KindStatuses,
        execute: gateBatch(ctx, ordered, statuses, n, tuning.batchSize, steps.gate),
      });
    }
    const decided = yield* defineStep({ name: decideStep, success: DecideResult, execute: decide(ctx, statuses) });
    if (decided === "refused") return "refused" as const;
    yield* defineStep({ name: finalGateStep, execute: finalGate(ctx, ordered, statuses) });
    const reviewId = yield* promotionSignature.await;
    return yield* defineStep({ name: commitStep, success: PromotionEnd, execute: commit(ctx, reviewId, statuses) });
  });

/**
 * The handler of `promotion@1` over the replay definition it starts, with the tuning of `choices.ts` unless a test
 * hands its own. Requires the workflow engine, `Db`, Record, Settings, the pack and Reviews.
 */
export const promotionOf = (replay: ReplayWorkflow, tuning: PromotionTuning = promotionTuning) =>
  promotion.layer(({ promotionId, bundleVersionId }, executionId) =>
    body(replay, tuning, { promotionId, bundleVersionId, executionId }),
  );
