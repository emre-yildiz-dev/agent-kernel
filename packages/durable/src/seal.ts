import { errorTagOf } from "@kernel/observability/errorTag";
import { Cause, Effect, Metric, type Scope } from "effect";
import { ClusterCallFailed, CronFailed, StepFailed, WorkflowFailed } from "./errors.js";

/**
 * Where a failure was sealed. A closed union, so the counter's `site` label is bounded. `gateway` is for the model
 * gateway (AD-18 names it), which may reuse `seal`.
 */
export type SealSite = "step" | "workflow" | "cron" | "gateway";

/** The span attribute that carries a sealed failure's reason, the same tag as the counter's `reason` label. */
export const ATTR_FAILURE_REASON = "kernel.failure.reason";

/**
 * Failures sealed by `seal`, labelled `site` (a {@link SealSite}) and `reason` (`errorTagOf` of the original cause:
 * a `_tag` or a class name bounded to an identifier, or `UnknownError`). No step or workflow name is a label: a
 * step name may carry an id, and each is already the name of its span.
 */
export const sealedFailuresTotal = Metric.counter("kernel_sealed_failures_total", {
  description: "Failures sealed into a field-free tag, by site and reason",
  incremental: true,
});

/**
 * THE SEAL (INV-18, AD-18): whatever `effect` fails or dies with becomes ONE fresh `replacement()`, and nothing else
 * of the original survives. Before the replacement, the original's reason is computed once with `errorTagOf`,
 * counted in {@link sealedFailuresTotal} under `{site, reason}`, and written to the current span as
 * {@link ATTR_FAILURE_REASON}. Inside a step body the current span is the step's own (named after the step), so the
 * reason sits beside the span's `exception.type`, which is the replacement's tag. Counting inside the body means a
 * memoized replay of a step is not counted twice.
 *
 * INTERRUPTS ARE RE-RAISED UNCHANGED AND NOT COUNTED, and the guard is `hasInterruptsOnly`, not `hasInterrupts`.
 * Suspension is a self-interrupt (`Workflow.suspend`), and so is an execution being moved or cancelled; the engine
 * reads an interrupts-only cause as "not finished" and replays. Sealed into a failure, a suspended body would be
 * stored as the execution's final answer. A MIXED cause keeps its interrupt reasons and has every other reason
 * replaced by the one tag: the engine still sees the interrupt (upstream re-runs an activity while its cause
 * `hasInterrupts`), and the stored part is the tag.
 */
export const seal =
  <E>(site: SealSite, replacement: () => E) =>
  <A, R>(effect: Effect.Effect<A, unknown, R>): Effect.Effect<A, E, R> =>
    Effect.catchCause(effect, (cause) => {
      // The cast is sound: an interrupts-only cause holds no `Fail` reason, so no `E` is lost.
      if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause as Cause.Cause<never>);
      const reason = errorTagOf(cause);
      const interrupts = cause.reasons.filter(Cause.isInterruptReason);
      const sealed = Cause.fail(replacement());
      return sealedFailuresTotal.pipe(
        Metric.withAttributes({ site, reason }),
        Metric.update(1),
        Effect.andThen(Effect.annotateCurrentSpan(ATTR_FAILURE_REASON, reason)),
        Effect.andThen(
          Effect.failCause(interrupts.length === 0 ? sealed : Cause.combine(Cause.fromReasons(interrupts), sealed)),
        ),
      );
    });

/**
 * A step or workflow body may not REQUIRE a `Scope`. Intersected with the body's type, this is `unknown` when `R`
 * holds no `Scope`, and an unsatisfiable object whose one key is the explanation when it does.
 *
 * Why: the engine provides that scope and closes it AFTER the seal has run, so a finalizer registered on it
 * (`Effect.addFinalizer`, `Effect.acquireRelease`) that fails or dies would reach the stored result verbatim. The
 * body's scope cannot be moved inside the seal: the engine's own finalizers live on it. So scoped work is wrapped
 * in `Effect.scoped` INSIDE the body, where its finalizers run before the seal does.
 *
 * Package-internal.
 */
export type ScopeFree<R> = [Extract<R, Scope.Scope>] extends [never]
  ? unknown
  : {
      readonly "a step or workflow body may not require a Scope: wrap scoped work in Effect.scoped inside it, so its finalizers run before the seal": never;
    };

/** A defect that is already one of this package's field-free tags: nothing of a cause can be in it. */
const isOwnTag = (defect: unknown): boolean =>
  defect instanceof StepFailed ||
  defect instanceof WorkflowFailed ||
  defect instanceof CronFailed ||
  defect instanceof ClusterCallFailed;

/**
 * THE CALL BOUNDARY: every DEFECT of `effect` becomes `ClusterCallFailed`, and everything else passes through
 * untouched. A typed failure (`WorkflowFailed`, `StepFailed`) keeps its value, an interrupt stays an interrupt
 * (suspension and cancellation are interrupts, and the engine depends on seeing them), and a success is the
 * success. It stands around every effect this package hands a caller that reaches the engine.
 *
 * Why a defect and not a typed failure: a fault in the engine that nobody downstream can act on stays a defect, and
 * the operations' declared error channels do not change. The replacement is authored here, never the caught value,
 * and the reason's annotations are carried across, as `redactCause` does: they hold the `effect/Cause/StackTrace`
 * frame (file, line, span name, no payload) that says where the call was made.
 *
 * A defect that is already one of this package's tags is left as it is: a throwing `idempotencyKey` is a
 * `Die(WorkflowFailed)` by design (`defineWorkflow.ts`). Not counted: it is not a failure of a body.
 *
 * Package-internal.
 */
export const sealDefects = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.catchCause(effect, (cause) => {
    if (!cause.reasons.some((reason) => Cause.isDieReason(reason) && !isOwnTag(reason.defect))) {
      return Effect.failCause(cause);
    }
    return Effect.failCause(
      Cause.fromReasons(
        cause.reasons.map((reason) =>
          Cause.isDieReason(reason) && !isOwnTag(reason.defect)
            ? Cause.makeDieReason(withoutFrames(new ClusterCallFailed())).annotate(Cause.reasonAnnotations(reason))
            : reason,
        ),
      ),
    );
  });

/**
 * A header with no frames, as `redactCause`'s `RedactedDefect` does. Constructed here, the error would capture the
 * JavaScript frames of this callback and of the call chain it runs on, and the span end copies them into
 * `exception.stacktrace`. Set to exactly the header Effect computes (`${name}: ${message}`), the rendered stack is
 * that header plus the carried `effect/Cause/StackTrace` frames.
 */
const withoutFrames = <E extends Error>(error: E): E => {
  error.stack = `${error.name}: ${error.message}`;
  return error;
};
