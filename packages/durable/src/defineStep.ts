import { Effect, Schema, type Scope } from "effect";
import { Activity, type WorkflowEngine } from "effect/workflow";
import { StepFailed } from "./errors.js";
import { type ScopeFree, seal, sealDefects } from "./seal.js";

/**
 * A durable step: an `Activity` whose every failure and defect is reduced to `StepFailed` by `seal("step", …)`
 * before the engine stores it, with interrupts re-raised unchanged. It is returned as the step CALL, the effect a
 * body yields, sealed at the call boundary too (below).
 *
 * Why: a raw `Activity` stores its exit as plain text, and a defect's text is its `message` and `cause` chain; for
 * a driver error, the statement and its bound parameters. The step's span ends with the same exit. Sealed, a failed
 * step's stored exit is `{"_tag":"StepFailed"}`, and the original's tag goes to the `kernel_sealed_failures_total`
 * counter and to the step span's `kernel.failure.reason` attribute.
 *
 * ONE EXCEPTION: upstream's interrupt re-run (`retryOnInterrupt` in `workflow/internal/activity.ts`) wraps the
 * activity outside the seal. When its attempts run out it stores
 * `Die("Activity \"<name>\" interrupted and retry attempts exhausted")`, which carries the step NAME. So a step
 * name holds no content: a fixed name, or one built from ids, counts and tags.
 *
 * - `name` must be unique within an execution, and is frozen once the workflow's version ships: the engine finds a
 *   finished step's stored result by it. A rerun at another level is a new step name (AD-5).
 * - `success` is the Schema of what the step returns, stored beside the execution. **Ids, counts and tags only**
 *   (INV-5): never a prompt, a model's output, an image or a person's data. The value is encoded with it INSIDE the
 *   seal, so a value its own Schema refuses (a refinement fails on well-typed values: `Schema.Int` given `1.5`) is
 *   `StepFailed` like any other failure. Upstream encodes it again, outside, under `orDie`; unvalidated, that would
 *   store a `Die(SchemaError)` carrying the check's message, which can quote the value.
 * - `execute` may fail with anything; the failure is replaced, so record what matters about it in the record,
 *   inside `execute`, before it fails.
 * - **No retry** (INV-5). The step is built with upstream's defaults: its interrupt policy re-runs a body only when
 *   its cause holds an interrupt, which is the rerun a step must tolerate, not a retry of a failure.
 *
 * ```ts
 * const level = yield* defineStep({ name: "level", success: LevelTag, execute: chooseLevel(jobId) });
 * ```
 *
 * An interrupted step runs again from its beginning, so `execute` must tolerate a repeat.
 *
 * **The call is sealed as well as the body.** Yielding a step runs upstream's `makeExecute`, which calls
 * `engine.activityExecute` OUTSIDE the step's body. The cluster engine can end a storage failure there in
 * `Effect.orDie` with the raw driver error underneath, and a span the body opens around the call would end with
 * it. So the returned effect is `sealDefects` of the activity: such a defect reaches the body as
 * `ClusterCallFailed`; a `StepFailed` and an interrupt pass unchanged.
 *
 * Two things the seal does NOT cover, because they end before it runs:
 *
 * - **A scope the engine closes.** `execute` may not require a `Scope` (a compile error, `ScopeFree`): wrap
 *   `acquireRelease` and `addFinalizer` work in `Effect.scoped` inside `execute`.
 * - **A span opened inside `execute`.** It ends with the raw failure before the seal replaces it. The step's own
 *   span (named after the step) is safe; a nested `Effect.withSpan` around code that can fail with a driver error
 *   must reduce that error to a tag first.
 */
export const defineStep = <R, Success extends Schema.Constraint = Schema.Void>(options: {
  readonly name: string;
  readonly success?: Success | undefined;
  readonly execute: Effect.Effect<Success["Type"], unknown, R> & ScopeFree<R>;
}): Effect.Effect<
  Success["Type"],
  StepFailed,
  | Exclude<
      R | Success["EncodingServices"],
      WorkflowEngine.WorkflowInstance | WorkflowEngine.WorkflowEngine | Scope.Scope
    >
  | Success["DecodingServices"]
  | WorkflowEngine.WorkflowEngine
  | WorkflowEngine.WorkflowInstance
> => {
  const success = options.success ?? (Schema.Void as unknown as Success);
  // The codec upstream stores the value with (`Schema.toCodecJson(success)` in `Activity.make`).
  const encode = Schema.encodeUnknownEffect(Schema.toCodecJson(success));
  const activity = Activity.make({
    name: options.name,
    success,
    error: StepFailed,
    execute: options.execute.pipe(
      Effect.tap((value) => encode(value)),
      seal("step", () => new StepFailed()),
    ),
  });
  return sealDefects(activity);
};
