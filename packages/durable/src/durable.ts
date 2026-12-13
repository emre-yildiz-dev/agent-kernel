import { type Duration, Effect, Schema } from "effect";
import { DurableClock, DurableDeferred, type Workflow, type WorkflowEngine } from "effect/workflow";
import { sealDefects } from "./seal.js";

/**
 * THE DURABLE PRIMITIVES A WORKFLOW BODY AND THE SERVER MAY USE, sealed at the call boundary.
 *
 * Why wrappers rather than upstream's `DurableClock` and `DurableDeferred`: each reaches the engine, and the engine
 * ends a failure underneath in `Effect.orDie` with the raw cause (a storage failure's `PersistenceError` holding the
 * driver error, a `MalformedMessage`, a decode's `SchemaError`). A span a body or an endpoint opens AROUND the call
 * would end with it. Every effect here is `sealDefects`-ed: any defect reaches the caller as the field-free
 * `ClusterCallFailed`, while suspension (an interrupt) and success pass unchanged.
 */

/**
 * A durable sleep inside a workflow body: the execution sleeps `duration` and survives a restart while it does.
 * `name` must be unique within the execution (it is the stored clock's key). At or under 60 s it runs in memory, as
 * an activity; above, it schedules a wake-up and suspends the execution.
 *
 * ```ts
 * yield* durableSleep({ name: "poll-replays/3", duration: "10 minutes" });
 * ```
 */
export const durableSleep = (options: {
  readonly name: string;
  readonly duration: Duration.Input;
}): Effect.Effect<void, never, WorkflowEngine.WorkflowEngine | WorkflowEngine.WorkflowInstance> =>
  sealDefects(DurableClock.sleep({ name: options.name, duration: options.duration }));

/**
 * A review id: a UUID version 7, the kernel's id form. The Schema is local because `durable` may not import
 * `domain`.
 */
const ReviewId = Schema.String.check(Schema.isUUID(7));

/**
 * An approval: a durable signal one execution waits for and the server completes with a REVIEW ID, and nothing
 * else (AD-11). The id names a review row; the waiting execution loads that row and verifies it. The engine's token
 * carries no identity, so who reviewed, and whether they may, is the record's business, never this signal's.
 *
 * Defined once, in a module the worker and the server both import, like a workflow definition.
 */
export interface DefinedApproval {
  /** The approval's name: the stored key of its completion within an execution. Frozen once it ships. */
  readonly name: string;
  /**
   * INSIDE A BODY: waits for the approval. The execution SUSPENDS until it is completed, surviving restarts, and
   * then returns the review id it was completed with. Interrupts (suspension) pass unchanged; any defect is
   * `ClusterCallFailed`.
   */
  readonly await: Effect.Effect<string, never, WorkflowEngine.WorkflowEngine | WorkflowEngine.WorkflowInstance>;
  /**
   * FROM THE SERVER: completes the approval of ONE execution, named by its workflow DEFINITION and EXECUTION ID,
   * with the id of the review row that was just written. The token is built here and never leaves the server
   * (tokens are unsigned). Completing an approval twice keeps the first id. The id is encoded FIRST, so one that is
   * not a UUID v7 dies as `ClusterCallFailed` and nothing is stored. Any other defect is `ClusterCallFailed` too.
   */
  readonly complete: (options: {
    readonly workflow: Workflow.Any;
    readonly executionId: string;
    readonly reviewId: string;
  }) => Effect.Effect<void, never, WorkflowEngine.WorkflowEngine>;
}

/**
 * Defines an approval by its `name`. Its value is a review id, so nothing a person wrote, and no decision, is ever
 * stored in the engine: the review row holds those.
 *
 * ```ts
 * // shared module, imported by both processes
 * export const PromotionSigned = defineApproval({ name: "promotion-signed" });
 *
 * // the body (worker)
 * const reviewId = yield* PromotionSigned.await;
 *
 * // the server, after the review row is written
 * yield* PromotionSigned.complete({ workflow: Promotion, executionId, reviewId });
 * ```
 */
export const defineApproval = (options: { readonly name: string }): DefinedApproval => {
  const deferred = DurableDeferred.make(options.name, { success: ReviewId });
  // Run FIRST: upstream's own encode casts its error type away, so a refused value would be an undeclared typed
  // `Fail(SchemaError)` that `sealDefects` passes through. Encoded here, a refusal is a defect, sealed, and nothing
  // is stored.
  const encode = Schema.encodeUnknownEffect(Schema.toCodecJson(ReviewId));
  return {
    name: options.name,
    await: sealDefects(DurableDeferred.await(deferred)),
    complete: ({ workflow, executionId, reviewId }) =>
      sealDefects(
        Effect.suspend(() =>
          // orDie: an id that is not a UUID v7 is a caller's bug. `sealDefects` replaces the defect with the
          // field-free `ClusterCallFailed`, so the `SchemaError` (which quotes the value) never leaves here.
          Effect.orDie(encode(reviewId)).pipe(
            Effect.andThen(
              DurableDeferred.succeed(deferred, {
                token: DurableDeferred.tokenFromExecutionId(deferred, { workflow, executionId }),
                value: reviewId,
              }),
            ),
          ),
        ),
      ),
  };
};
