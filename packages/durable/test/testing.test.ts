import { describe, expect, it } from "@effect/vitest";
import { defineStep, defineWorkflow } from "@kernel/durable";
import { ClusterCallFailed, StepFailed, WorkflowFailed } from "@kernel/durable/errors";
import { WorkflowTestLive } from "@kernel/durable/testing";
import { Cause, Effect, Exit, Layer, Option, Schema } from "effect";
import { Workflow, type WorkflowEngine } from "effect/workflow";
import { FakeDriverError, SECRET } from "./support/plantedSecret.js";
import { importsTestingEntry, repositoryRoot, scanSources } from "./support/testingImports.js";

/**
 * `WorkflowTestLive` (`@kernel/durable/testing`), the in-memory engine a caller's test runs its definitions on: no
 * PostgreSQL, no runner, no `cluster` tables. Imported here exactly as a caller imports it: the helpers from the
 * barrel, the tags from `@kernel/durable/errors`, the engine from its own path.
 *
 * What it must keep true (REQ-051): the seal holds in memory as it does on the cluster engine (pinned with a
 * raw-upstream control on the same engine); a two-step workflow completes; no production source imports it; and a
 * second build of it holds none of the first build's step results, which is how a test makes a step run again.
 */

class PlantedRejected extends Schema.TaggedError<PlantedRejected>()("PlantedRejected", { detail: Schema.String }) {}

let names = 0;
const fresh = (label: string) => `testing-test/${label}-${++names}@1`;
const Payload = { id: Schema.String } as const;

type Pollable = Workflow.Any & {
  readonly poll: (
    executionId: string,
  ) => Effect.Effect<Option.Option<Workflow.Result<unknown, unknown>>, never, WorkflowEngine.WorkflowEngine>;
};

/** Yields until the execution has a Complete result: in memory a started execution is a forked fiber. */
const completed = (workflow: Pollable, executionId: string) =>
  Effect.gen(function* () {
    for (let i = 0; i < 500; i++) {
      const polled = yield* workflow.poll(executionId);
      if (Option.isSome(polled) && polled.value._tag === "Complete") return polled.value;
      yield* Effect.yieldNow;
    }
    return yield* Effect.die(new Error(`${workflow._tag} never completed`));
  });

/** Everything a sink could render of a result: the pretty cause (which calls every `message` getter) and the JSON. */
const rendered = (result: Workflow.Result<unknown, unknown>): string =>
  result._tag === "Complete" && Exit.isFailure(result.exit)
    ? `${Cause.pretty(result.exit.cause)}\n${JSON.stringify(result.exit.cause)}`
    : JSON.stringify(result);

/** The exit's only reason is a `Fail` of `error`'s class. */
const failsWith = (exit: Exit.Exit<unknown, unknown>, error: abstract new (...args: never) => unknown): boolean =>
  Exit.isFailure(exit) &&
  exit.cause.reasons.length === 1 &&
  Cause.isFailReason(exit.cause.reasons[0] as Cause.Reason<unknown>) &&
  (exit.cause.reasons[0] as Cause.Fail<unknown>).error instanceof error;

describe("WorkflowTestLive, the in-memory engine for callers' tests", () => {
  it.effect("completes a two-step workflow with both step values", () =>
    Effect.gen(function* () {
      const steps: Array<string> = [];
      const TwoSteps = defineWorkflow({
        name: fresh("two-steps"),
        payload: Payload,
        idempotencyKey: ({ id }) => id,
        success: Schema.String,
      });
      const TwoStepsLive = TwoSteps.layer(({ id }) =>
        Effect.gen(function* () {
          const first = yield* defineStep({
            name: "first",
            success: Schema.String,
            execute: Effect.sync(() => {
              steps.push(`first ${id}`);
              return `a:${id}`;
            }),
          });
          return yield* defineStep({
            name: "second",
            success: Schema.String,
            execute: Effect.sync(() => {
              steps.push(`second ${id}`);
              return `${first}:b`;
            }),
          });
        }),
      );

      yield* Effect.gen(function* () {
        // Awaited: the caller gets the body's value.
        expect(yield* TwoSteps.execute({ id: "1" })).toBe("a:1:b");
        // Discarded: the caller gets the execution id, and `poll` the result once the execution settles.
        const executionId = yield* TwoSteps.execute({ id: "2" }, { discard: true });
        expect(executionId).toBe(yield* TwoSteps.executionId({ id: "2" }));
        const result = yield* completed(TwoSteps, executionId);
        expect(result._tag === "Complete" && result.exit).toEqual(Exit.succeed("a:2:b"));
        // The same idempotency key is the same execution: its value again, its steps not run again.
        expect(yield* TwoSteps.execute({ id: "1" })).toBe("a:1:b");
        expect(steps).toEqual(["first 1", "second 1", "first 2", "second 2"]);
      }).pipe(Effect.provide(TwoStepsLive.pipe(Layer.provideMerge(WorkflowTestLive))));
    }),
  );

  it.effect("the seal holds in memory: a body failure is WorkflowFailed, a step failure StepFailed", () =>
    Effect.gen(function* () {
      // A BODY that dies with a driver-shaped error, outside any step.
      const Dies = defineWorkflow({ name: fresh("body-dies"), payload: Payload, idempotencyKey: ({ id }) => id });
      const body = () => Effect.die(new FakeDriverError(SECRET));
      const bodyResult = yield* Effect.gen(function* () {
        const exit = yield* Effect.exit(Dies.execute({ id: "a" }));
        expect(failsWith(exit, WorkflowFailed)).toBe(true);
        return yield* completed(Dies, yield* Dies.executionId({ id: "a" }));
      }).pipe(Effect.provide(Dies.layer(body).pipe(Layer.provideMerge(WorkflowTestLive))));
      expect(rendered(bodyResult)).toContain("WorkflowFailed");
      expect(rendered(bodyResult)).not.toContain(SECRET);

      // CONTROL, on the same engine: a raw upstream body keeps the defect, getter and cause chain, in its result.
      // So the seal above is the constructors' doing, not the in-memory engine's.
      const Raw = Workflow.make(fresh("raw-body-dies"), { payload: Payload, idempotencyKey: ({ id }) => id });
      const rawResult = yield* Effect.gen(function* () {
        yield* Effect.exit(Raw.execute({ id: "a" }));
        return yield* completed(Raw, yield* Raw.executionId({ id: "a" }));
      }).pipe(Effect.provide(Raw.toLayer(body).pipe(Layer.provideMerge(WorkflowTestLive))));
      expect(rendered(rawResult)).toContain(`${SECRET}/getter`);
      expect(rendered(rawResult)).toContain(`${SECRET}/cause`);

      // A STEP that fails (the secret in a field) and one that dies (behind a getter and in the cause chain): the
      // body sees StepFailed, field-free, for both.
      const observed: Array<Exit.Exit<unknown, unknown>> = [];
      const Steps = defineWorkflow({ name: fresh("step-fails"), payload: Payload, idempotencyKey: ({ id }) => id });
      const StepsLive = Steps.layer(() =>
        Effect.gen(function* () {
          observed.push(
            yield* Effect.exit(
              defineStep({ name: "fails", execute: Effect.fail(new PlantedRejected({ detail: SECRET })) }),
            ),
          );
          observed.push(
            yield* Effect.exit(defineStep({ name: "dies", execute: Effect.die(new FakeDriverError(SECRET)) })),
          );
        }),
      );
      yield* Steps.execute({ id: "s" }).pipe(Effect.provide(StepsLive.pipe(Layer.provideMerge(WorkflowTestLive))));
      expect(observed).toHaveLength(2);
      for (const exit of observed) {
        expect(failsWith(exit, StepFailed)).toBe(true);
        expect(Exit.isFailure(exit) && Cause.pretty(exit.cause)).not.toContain(SECRET);
      }

      // AN ENGINE DEATH: in memory, `execute` of a workflow nobody registered on this engine dies inside upstream
      // with its own message. The caller sees the call boundary's ClusterCallFailed, and nothing of it.
      const Nobody = defineWorkflow({ name: fresh("unregistered"), payload: Payload, idempotencyKey: ({ id }) => id });
      const death = yield* Effect.exit(Nobody.execute({ id: "n" }, { discard: true })).pipe(
        Effect.provide(WorkflowTestLive),
      );
      const reasons = Exit.isFailure(death) ? death.cause.reasons : [];
      expect(reasons).toHaveLength(1);
      expect(Cause.isDieReason(reasons[0] as Cause.Reason<unknown>)).toBe(true);
      expect((reasons[0] as Cause.Die).defect).toBeInstanceOf(ClusterCallFailed);
    }),
  );

  it.effect("a stub handler stands in for a body the test does not run: a discarded start returns its id", () =>
    Effect.gen(function* () {
      const sent: Array<string> = [];
      const Started = defineWorkflow({ name: fresh("stubbed"), payload: Payload, idempotencyKey: ({ id }) => id });
      const StartedStub = Started.layer(({ id }) => Effect.sync(() => void sent.push(id)));

      yield* Effect.gen(function* () {
        const executionId = yield* Started.execute({ id: "m-1" }, { discard: true });
        expect(executionId).toBe(yield* Started.executionId({ id: "m-1" }));
        yield* completed(Started, executionId);
        expect(sent).toEqual(["m-1"]);
      }).pipe(Effect.provide(StartedStub.pipe(Layer.provideMerge(WorkflowTestLive))));
    }),
  );

  it.effect("a second build of the engine runs a completed step again: the call counter reads 1, then 2", () =>
    Effect.gen(function* () {
      // How a test simulates a crash and resume (story 16): the same workflow, the same idempotency key, on a
      // SECOND build of WorkflowTestLive. The first build stored the step's result and never runs it again; the
      // second holds no stored result, so the step body runs again against whatever outside state the test kept.
      let calls = 0;
      const Rerun = defineWorkflow({
        name: fresh("rerun"),
        payload: Payload,
        idempotencyKey: ({ id }) => id,
        success: Schema.Number,
      });
      const RerunLive = Rerun.layer(() =>
        defineStep({ name: "count", success: Schema.Number, execute: Effect.sync(() => ++calls) }),
      );
      const build = () => RerunLive.pipe(Layer.provideMerge(WorkflowTestLive));

      yield* Effect.gen(function* () {
        expect(yield* Rerun.execute({ id: "same-key" })).toBe(1);
        // On the same build, the same key returns the first execution's value; the step does not run again.
        expect(yield* Rerun.execute({ id: "same-key" })).toBe(1);
      }).pipe(Effect.provide(build()));
      expect(calls).toBe(1);

      expect(yield* Rerun.execute({ id: "same-key" }).pipe(Effect.provide(build()))).toBe(2);
      expect(calls).toBe(2);
    }),
  );
});

describe("no production source imports the testing entry (REQ-051)", () => {
  it("scanning the src of every package and app, the durable barrel included, finds no import of it", () => {
    const { offenders, scanned } = scanSources(repositoryRoot);
    // Not vacuous: the scan read this package's own sources, the barrel among them.
    expect(scanned).toBeGreaterThanOrEqual(7);
    expect(offenders).toEqual([]);
  });

  it("the same scanner finds a planted import (positive control), and ignores the path named in a comment", () => {
    expect(
      importsTestingEntry("apps/worker/src/main.ts", 'import { WorkflowTestLive } from "@kernel/durable/testing";'),
    ).toBe(true);
    expect(importsTestingEntry("packages/kernel/src/x.ts", 'export * from "@kernel/durable/testing";')).toBe(true);
    expect(importsTestingEntry("packages/kernel/src/x.ts", 'const m = await import("@kernel/durable/testing");')).toBe(
      true,
    );
    expect(
      importsTestingEntry("packages/durable/src/index.ts", 'export { WorkflowTestLive } from "./testing.js";'),
    ).toBe(true);
    expect(
      importsTestingEntry(
        "packages/durable/src/index.ts",
        '/** import { WorkflowTestLive } from "@kernel/durable/testing" */\n// import "@kernel/durable/testing"\nexport {};',
      ),
    ).toBe(false);
    expect(importsTestingEntry("packages/durable/src/index.ts", 'export { seal } from "./seal.js";')).toBe(false);
  });
});
