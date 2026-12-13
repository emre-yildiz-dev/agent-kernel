import { describe, expect, it } from "@effect/vitest";
import { defineStep } from "@kernel/durable/defineStep";
import { defineWorkflow } from "@kernel/durable/defineWorkflow";
import { StepFailed } from "@kernel/durable/errors";
import { ATTR_FAILURE_REASON } from "@kernel/durable/seal";
import { WorkflowTestLive } from "@kernel/durable/testing";
import { everythingTheExporterShips, recordingTracing } from "@kernel/observability/spans/spanRecorder";
import { Cause, Effect, Exit, Layer, Metric, Option, Schema } from "effect";
import { Activity, Workflow, type WorkflowEngine } from "effect/workflow";
import { FakeDriverError, SECRET } from "./support/plantedSecret.js";
import { sealedFailures } from "./support/sealedCount.js";

/**
 * `defineStep` on the in-memory engine (REQ-048, REQ-049, REQ-050, REQ-262). Each step runs inside a host workflow
 * whose body records the step's exit, as a real body would see it, and then fails with it, so the execution's
 * polled result is what the engine keeps. Each control runs the identical body through RAW `Activity.make` in a raw
 * `Workflow.make` on the same engine, so every absence is shown to be the seal's doing.
 */

class SecretRejected extends Schema.TaggedError<SecretRejected>()("SecretRejected", { detail: Schema.String }) {}

let names = 0;
const fresh = (label: string) => `step-test/${label}-${++names}@1`;
const Payload = { id: Schema.String } as const;

type Pollable = Workflow.Any & {
  readonly poll: (
    executionId: string,
  ) => Effect.Effect<Option.Option<Workflow.Result<unknown, unknown>>, never, WorkflowEngine.WorkflowEngine>;
};

/** Polls until the execution has a result. */
const settled = (workflow: Pollable, executionId: string) =>
  Effect.gen(function* () {
    for (let i = 0; i < 500; i++) {
      const polled = yield* workflow.poll(executionId);
      if (Option.isSome(polled)) return polled.value;
      yield* Effect.yieldNow;
    }
    return yield* Effect.die(new Error(`${workflow._tag} never produced a result`));
  });

/** Everything a sink could render of a result: `Cause.pretty` (which calls every `message` getter) and the JSON. */
const rendered = (result: Workflow.Result<unknown, unknown>): string =>
  result._tag === "Complete" && Exit.isFailure(result.exit)
    ? `${Cause.pretty(result.exit.cause)}\n${JSON.stringify(result.exit.cause)}`
    : JSON.stringify(result);

/** The exit's only reason is a `Fail`; its error, or the exit itself when it is not. */
const failedWith = (exit: Exit.Exit<unknown, unknown>): unknown =>
  Exit.isFailure(exit) &&
  exit.cause.reasons.length === 1 &&
  Cause.isFailReason(exit.cause.reasons[0] as Cause.Reason<unknown>)
    ? (exit.cause.reasons[0] as Cause.Fail<unknown>).error
    : exit;

/**
 * Runs `step` as the only work of a fresh host workflow defined with `defineWorkflow`. Returns the step's exit as the
 * body saw it and the execution's polled result.
 */
type TracingLayer = ReturnType<typeof recordingTracing>["layer"] | Layer.Layer<never>;

type InBody<A, E> = Effect.Effect<A, E, WorkflowEngine.WorkflowEngine | WorkflowEngine.WorkflowInstance>;

const throughDefinedHost = <A, E>(step: InBody<A, E>, tracing: TracingLayer = Layer.empty) =>
  Effect.gen(function* () {
    let observed: Exit.Exit<A, E> | undefined;
    const Host = defineWorkflow({ name: fresh("host"), payload: Payload, idempotencyKey: ({ id }) => id });
    const HostLive = Host.layer(() =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(step);
        observed = exit;
        return yield* Effect.asVoid(exit);
      }),
    );
    const result = yield* Effect.gen(function* () {
      yield* Effect.exit(Host.execute({ id: "a" }));
      return yield* settled(Host, yield* Host.executionId({ id: "a" }));
    }).pipe(Effect.provide(Layer.mergeAll(HostLive.pipe(Layer.provideMerge(WorkflowTestLive)), tracing)));
    if (observed === undefined) throw new Error("the host workflow never ran its step");
    return { exit: observed, result };
  });

/** The same, with a raw `Workflow.make` host: the control. */
const throughRawHost = <A, E>(step: InBody<A, E>) =>
  Effect.gen(function* () {
    let observed: Exit.Exit<A, E> | undefined;
    const Host = Workflow.make(fresh("raw-host"), { payload: Payload, idempotencyKey: ({ id }) => id });
    const HostLive = Host.toLayer(() =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(step);
        observed = exit;
        return yield* Effect.orDie(Effect.asVoid(exit));
      }),
    );
    const result = yield* Effect.gen(function* () {
      yield* Effect.exit(Host.execute({ id: "a" }));
      return yield* settled(Host as unknown as Pollable, yield* Host.executionId({ id: "a" }));
    }).pipe(Effect.provide(HostLive.pipe(Layer.provideMerge(WorkflowTestLive))));
    if (observed === undefined) throw new Error("the raw host never ran its step");
    return { exit: observed, result };
  });

const renderedExit = (exit: Exit.Exit<unknown, unknown>): string =>
  Exit.isFailure(exit) ? `${Cause.pretty(exit.cause)}\n${JSON.stringify(exit.cause)}` : JSON.stringify(exit);

describe("defineStep seals a failure (REQ-048)", () => {
  it.effect("a step body that fails or dies with a planted secret: the body sees StepFailed; nothing is kept", () =>
    Effect.gen(function* () {
      const bodies = {
        "fails, the secret in a field": Effect.fail(new SecretRejected({ detail: SECRET })),
        "dies, the secret behind a message getter and in the cause chain": Effect.die(new FakeDriverError(SECRET)),
        throws: Effect.sync(() => {
          throw new FakeDriverError(SECRET);
        }),
      };
      for (const [label, body] of Object.entries(bodies)) {
        const { exit, result } = yield* throughDefinedHost(defineStep({ name: "planted", execute: body }));
        expect(failedWith(exit), label).toBeInstanceOf(StepFailed);
        expect(renderedExit(exit), label).not.toContain(SECRET);
        expect(result._tag, label).toBe("Complete");
        expect(rendered(result), label).toContain("WorkflowFailed");
        expect(rendered(result), label).not.toContain(SECRET);
      }

      // CONTROL: the same bodies through raw `Activity.make` on the same engine keep the secret, in the exit the
      // body sees and in the execution's polled result.
      const rawDie = yield* throughRawHost(
        Activity.make({ name: "planted", execute: Effect.die(new FakeDriverError(SECRET)) }),
      );
      expect(renderedExit(rawDie.exit)).toContain(`${SECRET}/getter`);
      expect(renderedExit(rawDie.exit)).toContain(`${SECRET}/cause`);
      expect(rendered(rawDie.result)).toContain(`${SECRET}/getter`);
      const rawFail = yield* throughRawHost(
        Activity.make({
          name: "planted",
          error: SecretRejected,
          execute: Effect.fail(new SecretRejected({ detail: SECRET })),
        }),
      );
      expect(renderedExit(rawFail.exit)).toContain(SECRET);
      expect(rendered(rawFail.result)).toContain(SECRET);
    }),
  );

  it.effect("the step call's declared error channel is exactly StepFailed", () =>
    Effect.gen(function* () {
      const step = defineStep({ name: "typed", execute: Effect.fail(new SecretRejected({ detail: SECRET })) });
      // Checked both ways at compile time, so `never`, `unknown` or a union fails `just check`.
      type ErrorOf<T> = T extends Effect.Effect<unknown, infer E, unknown> ? E : never;
      const exactlyStepFailed: [ErrorOf<typeof step>] extends [StepFailed]
        ? [StepFailed] extends [ErrorOf<typeof step>]
          ? true
          : false
        : false = true;
      expect(exactlyStepFailed).toBe(true);
      expect(failedWith((yield* throughDefinedHost(step)).exit)).toBeInstanceOf(StepFailed);
    }),
  );

  it.effect("a finalizer that dies inside the step's own Effect.scoped is sealed like the body", () =>
    Effect.gen(function* () {
      const step = defineStep({
        name: "finalizer-dies",
        execute: Effect.scoped(
          Effect.andThen(
            Effect.addFinalizer(() => Effect.die(new FakeDriverError(SECRET))),
            Effect.void,
          ),
        ),
      });
      const { exit, result } = yield* throughDefinedHost(step);
      expect(failedWith(exit)).toBeInstanceOf(StepFailed);
      expect(rendered(result)).not.toContain(SECRET);
    }),
  );

  it("refuses, at compile time, a body that needs a Scope: the engine would close it outside the seal", () => {
    // The `@ts-expect-error` is the assertion: `just check` fails with TS2578 if it stops being an error.
    const refused = defineStep({
      name: "needs-scope",
      // @ts-expect-error: `execute` requires Scope; wrap it in Effect.scoped inside the step.
      execute: Effect.addFinalizer(() => Effect.void),
    });
    expect(refused).toBeDefined();
  });

  it.live("re-raises an interrupt instead of failing: upstream runs the step again and it succeeds", () =>
    Effect.gen(function* () {
      // The rerun a step must tolerate (AD-5), not a retry of a failure: turned into StepFailed, the interrupt
      // would be stored as the step's final answer.
      let attempts = 0;
      const step = defineStep({
        name: "interrupted-once",
        success: Schema.String,
        execute: Effect.suspend(() => (++attempts === 1 ? Effect.interrupt : Effect.succeed("second attempt"))),
      });
      const { exit } = yield* throughDefinedHost(step);
      expect(exit).toEqual(Exit.succeed("second attempt"));
      expect(attempts).toBe(2);
    }),
  );

  it.effect("returns the step's value on success", () =>
    Effect.gen(function* () {
      const step = defineStep({ name: "counts", success: Schema.Number, execute: Effect.succeed(42) });
      expect((yield* throughDefinedHost(step)).exit).toEqual(Exit.succeed(42));
    }),
  );
});

describe("a step value outside its Schema (REQ-049)", () => {
  /** What upstream's encode failure says, measured through the raw control below. */
  const CHECK_MESSAGE = "length of at most 3";

  it.effect(
    "a planted secret given to a max-length-3 Schema: StepFailed; the result holds neither value nor message",
    () =>
      Effect.gen(function* () {
        const Short = Schema.String.check(Schema.isMaxLength(3));
        const { exit, result } = yield* throughDefinedHost(
          defineStep({ name: "too-long", success: Short, execute: Effect.succeed(SECRET) }),
        );
        expect(failedWith(exit)).toBeInstanceOf(StepFailed);
        expect(rendered(result)).not.toContain(SECRET);
        expect(renderedExit(exit)).not.toContain(SECRET);
        expect(rendered(result)).not.toContain(CHECK_MESSAGE);
        expect(renderedExit(exit)).not.toContain(CHECK_MESSAGE);

        // CONTROL: the same value through raw `Activity.make` is a Die of upstream's encode, and the execution's
        // result carries the check's message.
        const raw = yield* throughRawHost(
          Activity.make({ name: "too-long", success: Short, execute: Effect.succeed(SECRET) }),
        );
        expect(rendered(raw.result)).toContain("SchemaError");
        expect(rendered(raw.result)).toContain(CHECK_MESSAGE);
      }),
  );
});

describe("a step never retries a failure (REQ-050)", () => {
  it.effect("a step body that fails runs once in one execution", () =>
    Effect.gen(function* () {
      let calls = 0;
      const step = defineStep({
        name: "fails-once",
        execute: Effect.suspend(() => {
          calls++;
          return Effect.fail(new SecretRejected({ detail: SECRET }));
        }),
      });
      const { exit } = yield* throughDefinedHost(step);
      expect(failedWith(exit)).toBeInstanceOf(StepFailed);
      expect(calls).toBe(1);
    }),
  );
});

describe("a sealed step failure is counted and on the step span (REQ-262)", () => {
  it.effect("SecretRejected: the counter reads 1 under {step, SecretRejected}; the span carries the reason", () =>
    Effect.gen(function* () {
      const tracing = recordingTracing(true);
      const stepName = "rejects-secret";
      const { exit } = yield* throughDefinedHost(
        defineStep({ name: stepName, execute: Effect.fail(new SecretRejected({ detail: SECRET })) }),
        tracing.layer,
      );
      expect(failedWith(exit)).toBeInstanceOf(StepFailed);

      const counted = yield* sealedFailures;
      expect(counted.count("step", "SecretRejected")).toBe(1);
      expect(counted.labels).not.toContain(SECRET);

      const spans = tracing.exported();
      const stepSpan = spans.find((span) => span.name === stepName);
      expect(stepSpan, "the step span was exported").toBeDefined();
      expect(stepSpan?.attributes[ATTR_FAILURE_REASON]).toBe("SecretRejected");
      expect(stepSpan?.events.find((event) => event.name === "exception")?.attributes["exception.type"]).toBe(
        "StepFailed",
      );
      expect(spans.length).toBeGreaterThan(0);
      for (const span of spans) expect(everythingTheExporterShips(span), span.name).not.toContain(SECRET);
    }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
  );
});
