import { describe, expect, it } from "@effect/vitest";
import { defineStep } from "@kernel/durable/defineStep";
import { defineWorkflow } from "@kernel/durable/defineWorkflow";
import { ClusterCallFailed, CronFailed, StepFailed, WorkflowFailed } from "@kernel/durable/errors";
import { ATTR_FAILURE_REASON, seal, sealDefects } from "@kernel/durable/seal";
import { WorkflowTestLive } from "@kernel/durable/testing";
import { everythingTheExporterShips, recordingTracing } from "@kernel/observability/spans/spanRecorder";
import { Cause, Effect, Exit, Layer, Metric, Schema } from "effect";
import { FakeDriverError, SECRET } from "./support/plantedSecret.js";
import { sealedFailures } from "./support/sealedCount.js";

/**
 * `seal`, the projection every helper ends in (REQ-048, REQ-262), and `sealDefects`, the call boundary. The reason a
 * sealed failure is counted and annotated with is `errorTagOf` of the original cause: a bounded tag, never a value
 * or a message.
 */

describe("seal", () => {
  const toStepFailed = seal("step", () => new StepFailed());

  it.effect("re-raises an interrupts-only cause unchanged, and does not count it", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(toStepFailed(Effect.interrupt));
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      const counted = yield* sealedFailures;
      expect(counted.labels).toBe("[]");
    }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
  );

  it.effect("keeps a mixed cause's interrupts and replaces every other reason with the one tag", () =>
    Effect.gen(function* () {
      const mixed = Cause.combine(Cause.die(new FakeDriverError(SECRET)), Cause.interrupt(7));
      const exit = yield* Effect.exit(toStepFailed(Effect.failCause(mixed)));
      if (!Exit.isFailure(exit)) throw new Error("expected a failure");
      const reasons = exit.cause.reasons;
      expect(reasons.filter(Cause.isInterruptReason)).toHaveLength(1);
      expect(reasons.filter(Cause.isDieReason)).toHaveLength(0);
      expect(reasons.filter(Cause.isFailReason).map((reason) => reason.error)).toEqual([new StepFailed()]);
      expect(Cause.pretty(exit.cause)).not.toContain(SECRET);
      expect((yield* sealedFailures).count("step", "FakeDriverError")).toBe(1);
    }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
  );

  it.effect("leaves a success alone", () =>
    Effect.gen(function* () {
      expect(yield* toStepFailed(Effect.succeed("ok"))).toBe("ok");
    }),
  );
});

/**
 * THE FALLBACK REASON (REQ-262). A body that dies with something that does not name itself as a type gets a fixed
 * tag: `new Error(SECRET)` is `Error` (its class), a bare string is `UnknownError`, and a plain object whose `_tag`
 * is not identifier-shaped is `UnknownError`. The value and the message never become a label or an attribute.
 */
describe("the reason of a sealed failure is a fixed tag, never the value (REQ-262)", () => {
  const deaths: ReadonlyArray<readonly [string, () => unknown, string]> = [
    ["new Error(SECRET)", () => new Error(SECRET), "Error"],
    ["the string SECRET", () => SECRET, "UnknownError"],
    ["an object whose _tag is the secret", () => ({ _tag: `sk-live ${SECRET}` }), "UnknownError"],
  ];

  let names = 0;
  const Payload = { id: Schema.String } as const;

  for (const [label, death, reason] of deaths) {
    it.effect(`a step body and a workflow body that die with ${label}: reason ${reason}`, () =>
      Effect.gen(function* () {
        const tracing = recordingTracing(true);
        const stepName = `dies-${++names}`;
        const Def = defineWorkflow({
          name: `seal-test/fallback-${names}@1`,
          payload: Payload,
          idempotencyKey: ({ id }) => id,
        });
        const DefLive = Def.layer(() =>
          Effect.gen(function* () {
            yield* Effect.exit(defineStep({ name: stepName, execute: Effect.die(death()) }));
            return yield* Effect.die(death());
          }),
        );
        const exit = yield* Effect.exit(Def.execute({ id: "a" })).pipe(
          Effect.provide(Layer.mergeAll(DefLive.pipe(Layer.provideMerge(WorkflowTestLive)), tracing.layer)),
        );
        expect(Exit.isFailure(exit) && (exit.cause.reasons[0] as Cause.Fail<unknown>).error).toBeInstanceOf(
          WorkflowFailed,
        );

        const counted = yield* sealedFailures;
        expect(counted.count("step", reason)).toBe(1);
        expect(counted.count("workflow", reason)).toBe(1);
        expect(counted.labels).not.toContain(SECRET);

        const spans = tracing.exported();
        const stepSpan = spans.find((span) => span.name === stepName);
        expect(stepSpan, "the step span was exported").toBeDefined();
        expect(stepSpan?.attributes[ATTR_FAILURE_REASON]).toBe(reason);
        // In memory the body runs under the `<workflow>.execute` span, so the workflow seal annotates that one.
        const executeSpan = spans.find((span) => span.name === `${Def._tag}.execute`);
        expect(executeSpan, "the execute span was exported").toBeDefined();
        expect(executeSpan?.attributes[ATTR_FAILURE_REASON]).toBe(reason);
        for (const span of spans) expect(everythingTheExporterShips(span), span.name).not.toContain(SECRET);
      }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
    );
  }
});

describe("sealDefects, the call boundary", () => {
  it.effect("replaces every defect with ClusterCallFailed and keeps a typed failure and an interrupt", () =>
    Effect.gen(function* () {
      const died = yield* Effect.exit(sealDefects(Effect.die(new FakeDriverError(SECRET))));
      expect(Exit.isFailure(died) && (died.cause.reasons[0] as Cause.Die).defect).toBeInstanceOf(ClusterCallFailed);
      expect(Exit.isFailure(died) && Cause.pretty(died.cause)).not.toContain(SECRET);

      const typed = yield* Effect.exit(sealDefects(Effect.fail(new WorkflowFailed())));
      expect(Exit.isFailure(typed) && (typed.cause.reasons[0] as Cause.Fail<unknown>).error).toBeInstanceOf(
        WorkflowFailed,
      );

      const interrupted = yield* Effect.exit(sealDefects(Effect.interrupt));
      expect(Exit.isFailure(interrupted) && Cause.hasInterruptsOnly(interrupted.cause)).toBe(true);

      // A mixed cause keeps its interrupt and its typed failure; only the defect is replaced.
      const mixed = Cause.combine(
        Cause.combine(Cause.interrupt(1), Cause.fail(new WorkflowFailed())),
        Cause.die(new FakeDriverError(SECRET)),
      );
      const exit = yield* Effect.exit(sealDefects(Effect.failCause(mixed)));
      expect(Exit.isFailure(exit) && exit.cause.reasons.map((reason) => reason._tag)).toEqual([
        "Interrupt",
        "Fail",
        "Die",
      ]);
      expect(Exit.isFailure(exit) && (exit.cause.reasons[2] as Cause.Die).defect).toBeInstanceOf(ClusterCallFailed);

      // A defect that is already one of this package's tags is left as it is.
      const own = yield* Effect.exit(sealDefects(Effect.die(new WorkflowFailed())));
      expect(Exit.isFailure(own) && (own.cause.reasons[0] as Cause.Die).defect).toBeInstanceOf(WorkflowFailed);

      expect(yield* sealDefects(Effect.succeed("ok"))).toBe("ok");
    }),
  );
});

/**
 * THE FIELD SET IS THE CONTRACT (INV-18). Each tag is what the engine stores for a failed step, execution or call,
 * and the exit of a span. An optional field is invisible to every value-based check, so this asserts on the
 * DECLARED fields.
 */
describe("the four tags declare no fields", () => {
  for (const [Class, tag] of [
    [StepFailed, "StepFailed"],
    [WorkflowFailed, "WorkflowFailed"],
    [CronFailed, "CronFailed"],
    [ClusterCallFailed, "ClusterCallFailed"],
  ] as const) {
    it(`${tag}: no field but its tag, not message, not name, not cause`, () => {
      expect(Object.keys(Class.fields)).toEqual(["_tag"]);
      const error = new Class();
      expect(error.message).toBe("");
      expect(JSON.stringify(Schema.encodeSync(Schema.toCodecJson(Class))(error))).toBe(`{"_tag":"${tag}"}`);
    });
  }
});
