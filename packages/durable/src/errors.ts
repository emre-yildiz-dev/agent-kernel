import { Schema } from "effect";

/**
 * The failure tags of `@kernel/durable` (INV-18, AD-18). Callers import them from `@kernel/durable/errors`; the
 * barrel holds the helpers only.
 *
 * NO FIELDS, EVER, on any of them: not `message`, not `name`, not `cause`, not optional ones. Each is stored by the
 * engine as a step's or an execution's result, and each is the exit of a span. Whatever a tag carried would go to
 * both. A failure's reason reaches a counter and a span attribute as a tag (`seal.ts`); its content belongs in the
 * record. `test/seal.test.ts` pins the declared field set.
 *
 * `Schema.TaggedError`, not `Data.TaggedError`: each crosses a serialization boundary, the engine's stored result.
 */

/** Every failure and every defect of a step defined with `defineStep`, reduced to its tag. */
export class StepFailed extends Schema.TaggedError<StepFailed>()("StepFailed", {}) {}

/**
 * Every failure and every defect of a workflow body defined with `defineWorkflow`, reduced to its tag: one raised
 * outside any step, a `StepFailed` from a step, and a body that throws while it is being built. It is the stored
 * result of the execution and what `<workflow>.poll` hands its caller.
 */
export class WorkflowFailed extends Schema.TaggedError<WorkflowFailed>()("WorkflowFailed", {}) {}

/**
 * Every failure and every defect of one cron tick defined with `defineCron`, reduced to its tag. It ends the tick's
 * `Cron.<name>` span; the tick itself then succeeds, so the cron never sees a failure (`defineCron.ts`).
 */
export class CronFailed extends Schema.TaggedError<CronFailed>()("CronFailed", {}) {}

/**
 * A DEFECT of a call into the engine, with the original withheld: "the engine call died, for any reason". Raised by
 * `sealDefects` (`seal.ts`) around every effect this package hands a caller that reaches the engine: a defined
 * workflow's `execute`, `poll`, `interrupt`, `resume` and `executionId`; a defined step's call inside a body;
 * `durableSleep`; an approval's `await` and `complete`.
 *
 * Why it exists: upstream ends a failure underneath such a call in `Effect.orDie` with the raw cause (a storage
 * failure's `PersistenceError` holding the driver error, a `MalformedMessage`, a decode's `SchemaError`). A span the
 * caller opens around the call would end with that defect.
 *
 * What a caller cannot tell apart: every such defect collapses into this one tag. What stays distinguishable,
 * because it is not a defect: a typed `WorkflowFailed`, a polled `Workflow.Result` (an interrupted execution
 * included), and an interrupt of the call itself, which passes the seal unchanged.
 */
export class ClusterCallFailed extends Schema.TaggedError<ClusterCallFailed>()("ClusterCallFailed", {}) {}
