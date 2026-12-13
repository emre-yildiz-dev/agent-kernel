import { Layer } from "effect";
import { MessageStorage, RunnerHealth, RunnerStorage, Runners, Sharding, ShardingConfig } from "effect/cluster";
import { WorkflowEngine } from "effect/workflow";

/**
 * THE IN-MEMORY ENGINE FOR TESTS: upstream's `WorkflowEngine.layerMemory`, behind this package's seal. It runs a
 * defined workflow's body in the test's own process: no PostgreSQL, no runner, no `cluster` tables (INV-5: unit
 * tests need no database).
 *
 * FOR TESTS ONLY, and only through its own path: `import { WorkflowTestLive } from "@kernel/durable/testing"`. It
 * is not in the barrel, and `test/testing.test.ts` fails if any `src` file of a package or an app, this package's
 * barrel included, names the path.
 *
 * THE SEAL HOLDS HERE AS IT DOES ON THE CLUSTER ENGINE, because it is not in the engine: it is in the constructors
 * (`defineWorkflow`'s `layer` and operations, `defineStep`, `durableSleep`, `defineApproval`). A body's failure or
 * defect is `WorkflowFailed`, a step's `StepFailed`, and an engine call that dies is `ClusterCallFailed`. Pinned in
 * `test/testing.test.ts`, with a raw-upstream control on this same engine.
 *
 * WHAT DIFFERS FROM THE CLUSTER ENGINE. Know these before trusting a green test:
 *
 * - **A definition's `execute` needs its handler on the SAME engine.** In memory, `execute` of a workflow nobody
 *   registered dies in upstream (`ClusterCallFailed` here). Provide the real `layer(body)` or a stub,
 *   `Def.layer(() => Effect.void).pipe(Layer.provideMerge(WorkflowTestLive))`, for every definition the code under
 *   test starts.
 * - **One engine per build.** Each `Effect.provide` of the layer builds a fresh engine, and a handler registered on
 *   one is invisible to another: provide the handlers and the engine in ONE layer. A second build also holds none
 *   of the first build's step results, which is how a test makes a step run again (`agent-patterns/testing.md`).
 * - **Nothing is serialized.** No payload, value or result is written as JSON and read back. The encode of a value
 *   against its `success` still runs inside the seal, so a refused value is still the tag.
 * - **Nothing restarts.** There is no crash, no replay from storage, no second process and no poll interval: an
 *   approval or a clock resumes an execution at once.
 * - **A resumed execution REPLAYS its body, as on the cluster engine.** A step's (and a short sleep's) stored
 *   result is returned without running it again, but code outside a step runs once per replay. What must happen
 *   once belongs inside a step.
 * - **Time is the fiber's `Clock`.** A `durableSleep` at or under 60 s is an activity around `Effect.sleep`; above
 *   it, a clock the engine schedules with `Effect.delay`. Both run on the caller's clock, so under `it.effect` the
 *   `TestClock` drives them.
 * - **No crons.** `defineCron` needs `Sharding`, which this does not provide. Test a tick's body with `cronTick`
 *   from `@kernel/durable/defineCron`, or run the real cron on `ShardingTestLive` below.
 */
export const WorkflowTestLive: Layer.Layer<WorkflowEngine.WorkflowEngine> = WorkflowEngine.layerMemory;

/**
 * AN IN-MEMORY `Sharding` FOR TESTS: what a cron defined with `defineCron` needs to run for real in a test outside
 * this package. Upstream's `Sharding.layer` over no-op runners, in-memory message and runner storage and no-op health
 * checks, with a 100 ms `entityMessagePollInterval`, as upstream's own `ClusterCron` tests build it. Under `it.effect`
 * a cron then ticks as the test moves `TestClock` in 100 ms steps.
 *
 * FOR TESTS ONLY, by this path, like `WorkflowTestLive`. It runs no workflow: merge it with `WorkflowTestLive` when a
 * test needs both.
 */
export const ShardingTestLive: Layer.Layer<Sharding.Sharding> = Sharding.layer.pipe(
  Layer.provide(Runners.layerNoop),
  Layer.provide(MessageStorage.layerMemory),
  Layer.provide([RunnerStorage.layerMemory, RunnerHealth.layerNoop]),
  Layer.provide(ShardingConfig.layer({ entityMessagePollInterval: 100 })),
);
