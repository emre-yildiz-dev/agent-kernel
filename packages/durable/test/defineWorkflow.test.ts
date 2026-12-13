import { describe, expect, it } from "@effect/vitest";
import { defineStep } from "@kernel/durable/defineStep";
import { defineWorkflow } from "@kernel/durable/defineWorkflow";
import { ClusterCallFailed, WorkflowFailed } from "@kernel/durable/errors";
import { WorkflowTestLive } from "@kernel/durable/testing";
import { everythingTheExporterShips, recordingTracing } from "@kernel/observability/spans/spanRecorder";
import { Cause, Context, Effect, Exit, Layer, Option, Schema } from "effect";
import { Workflow, WorkflowEngine } from "effect/workflow";
import { FakeDriverError, SECRET } from "./support/plantedSecret.js";

/**
 * `defineWorkflow` on the in-memory engine (REQ-048). "What would be stored" is the execution's `Workflow.Result`
 * encoded through `Workflow.Result({ success, error })`'s JSON codec, the Schema the cluster engine stores an
 * execution's result with. Each control registers the identical body through raw `Workflow.make` on the same engine.
 */

class SecretRejected extends Schema.TaggedError<SecretRejected>()("SecretRejected", { detail: Schema.String }) {}

const Payload = { id: Schema.String } as const;
let names = 0;
const fresh = (label: string) => `workflow-test/${label}-${++names}@1`;

/** Registers `layer` on a fresh in-memory engine and runs `body` against it. */
/** `tracing`, when given, is merged into the same `Effect.provide`. */
const onEngine = <A, E>(
  layer: Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>,
  body: Effect.Effect<A, E, WorkflowEngine.WorkflowEngine>,
  tracing: ReturnType<typeof recordingTracing>["layer"] | Layer.Layer<never> = Layer.empty,
) => body.pipe(Effect.provide(Layer.mergeAll(layer.pipe(Layer.provideMerge(WorkflowTestLive)), tracing)));

/** The execution's result as JSON, through the codec the cluster engine stores it with. */
const storedResult = (workflow: Workflow.Any, result: Workflow.Result<unknown, unknown>): string =>
  JSON.stringify(
    Schema.encodeUnknownSync(
      Schema.toCodecJson(
        Workflow.Result({ success: workflow.successSchema, error: workflow.errorSchema }),
      ) as unknown as Schema.Codec<unknown, unknown>,
    )(result),
  );

/** Everything a sink could render of a result: `Cause.pretty` and the JSON of the cause. */
const rendered = (result: Workflow.Result<unknown, unknown>): string =>
  result._tag === "Complete" && Exit.isFailure(result.exit)
    ? `${Cause.pretty(result.exit.cause)}\n${JSON.stringify(result.exit.cause)}`
    : JSON.stringify(result);

/** Polls until the execution has a result: in memory a started execution is a forked fiber. */
const settled = (
  workflow: Workflow.Any & {
    readonly poll: (
      id: string,
    ) => Effect.Effect<Option.Option<Workflow.Result<unknown, unknown>>, never, WorkflowEngine.WorkflowEngine>;
  },
  executionId: string,
) =>
  Effect.gen(function* () {
    for (let i = 0; i < 500; i++) {
      const polled = yield* workflow.poll(executionId);
      if (Option.isSome(polled)) return polled.value;
      yield* Effect.yieldNow;
    }
    return yield* Effect.die(new Error(`${workflow._tag} never produced a result`));
  });

const failsWith = (exit: Exit.Exit<unknown, unknown>, error: abstract new (...args: never) => unknown): boolean =>
  Exit.isFailure(exit) &&
  exit.cause.reasons.length === 1 &&
  Cause.isFailReason(exit.cause.reasons[0] as Cause.Reason<unknown>) &&
  (exit.cause.reasons[0] as Cause.Fail<unknown>).error instanceof error;

const BARE_TAG =
  '{"_tag":"Complete","exit":{"_tag":"Failure","cause":[{"_tag":"Fail","error":{"_tag":"WorkflowFailed"}}]}}';

describe("defineWorkflow seals its body (REQ-048)", () => {
  it.effect("a body that dies outside any step: Fail(WorkflowFailed), and the result holds no secret", () =>
    Effect.gen(function* () {
      const Def = defineWorkflow({ name: fresh("body-dies"), payload: Payload, idempotencyKey: ({ id }) => id });
      const body = () => Effect.die(new FakeDriverError(SECRET));

      const { exit, result } = yield* onEngine(
        Def.layer(body),
        Effect.gen(function* () {
          const exit = yield* Effect.exit(Def.execute({ id: "a" }));
          return { exit, result: yield* settled(Def, yield* Def.executionId({ id: "a" })) };
        }),
      );
      expect(failsWith(exit, WorkflowFailed)).toBe(true);
      expect(storedResult(Def, result)).toBe(BARE_TAG);
      expect(rendered(result)).not.toContain(SECRET);

      // CONTROL: the same body through raw `Workflow.make` keeps the defect, getter and cause chain, in the result
      // (`CaptureDefects` folds it into `Complete`).
      const Raw = Workflow.make(fresh("raw-body-dies"), { payload: Payload, idempotencyKey: ({ id }) => id });
      const rawResult = yield* onEngine(
        Raw.toLayer(body),
        Effect.gen(function* () {
          yield* Effect.exit(Raw.execute({ id: "a" }));
          return yield* settled(Raw, yield* Raw.executionId({ id: "a" }));
        }),
      );
      expect(storedResult(Raw, rawResult)).toContain(`${SECRET}/getter`);
      expect(storedResult(Raw, rawResult)).toContain(`${SECRET}/cause`);
    }),
  );

  it.effect("a body that throws while it is being built: Fail(WorkflowFailed), no secret", () =>
    Effect.gen(function* () {
      const Def = defineWorkflow({ name: fresh("body-throws"), payload: Payload, idempotencyKey: ({ id }) => id });
      const body = (): Effect.Effect<void> => {
        throw new FakeDriverError(SECRET);
      };
      const { exit, result } = yield* onEngine(
        Def.layer(body),
        Effect.gen(function* () {
          const exit = yield* Effect.exit(Def.execute({ id: "a" }));
          return { exit, result: yield* settled(Def, yield* Def.executionId({ id: "a" })) };
        }),
      );
      expect(failsWith(exit, WorkflowFailed)).toBe(true);
      expect(storedResult(Def, result)).toBe(BARE_TAG);
      expect(rendered(result)).not.toContain(SECRET);

      // CONTROL: raw `Workflow.make` with the same throwing body leaks the throw.
      const Raw = Workflow.make(fresh("raw-body-throws"), { payload: Payload, idempotencyKey: ({ id }) => id });
      const rawResult = yield* onEngine(
        Raw.toLayer(body),
        Effect.gen(function* () {
          yield* Effect.exit(Raw.execute({ id: "a" }));
          return yield* settled(Raw, yield* Raw.executionId({ id: "a" }));
        }),
      );
      expect(rendered(rawResult)).toContain(SECRET);
    }),
  );

  it.effect("a typed failure of the body, and a failed step, are WorkflowFailed", () =>
    Effect.gen(function* () {
      const Fails = defineWorkflow({ name: fresh("body-fails"), payload: Payload, idempotencyKey: ({ id }) => id });
      const fails = yield* onEngine(
        Fails.layer(() => Effect.fail(new SecretRejected({ detail: SECRET }))),
        Effect.gen(function* () {
          const exit = yield* Effect.exit(Fails.execute({ id: "a" }));
          return { exit, result: yield* settled(Fails, yield* Fails.executionId({ id: "a" })) };
        }),
      );
      expect(failsWith(fails.exit, WorkflowFailed)).toBe(true);
      expect(storedResult(Fails, fails.result)).toBe(BARE_TAG);

      const StepDies = defineWorkflow({ name: fresh("step-dies"), payload: Payload, idempotencyKey: ({ id }) => id });
      const step = defineStep({ name: "dies", execute: Effect.die(new FakeDriverError(SECRET)) });
      const exit = yield* onEngine(
        StepDies.layer(() => step),
        Effect.exit(StepDies.execute({ id: "a" })),
      );
      expect(failsWith(exit, WorkflowFailed)).toBe(true);
    }),
  );

  it.effect("a value its own success Schema refuses is WorkflowFailed, with nothing of the value", () =>
    Effect.gen(function* () {
      const Short = defineWorkflow({
        name: fresh("too-long"),
        payload: Payload,
        idempotencyKey: ({ id }) => id,
        success: Schema.String.check(Schema.isMaxLength(3)),
      });
      const { exit, result } = yield* onEngine(
        Short.layer(() => Effect.succeed(SECRET)),
        Effect.gen(function* () {
          const exit = yield* Effect.exit(Short.execute({ id: "a" }));
          return { exit, result: yield* settled(Short, yield* Short.executionId({ id: "a" })) };
        }),
      );
      expect(failsWith(exit, WorkflowFailed)).toBe(true);
      expect(storedResult(Short, result)).toBe(BARE_TAG);
    }),
  );

  it.effect("a finalizer that dies inside the body's own Effect.scoped is sealed like the body", () =>
    Effect.gen(function* () {
      const Def = defineWorkflow({ name: fresh("finalizer-dies"), payload: Payload, idempotencyKey: ({ id }) => id });
      const { exit, result } = yield* onEngine(
        Def.layer(() =>
          Effect.scoped(
            Effect.andThen(
              Effect.addFinalizer(() => Effect.die(new FakeDriverError(SECRET))),
              Effect.void,
            ),
          ),
        ),
        Effect.gen(function* () {
          const exit = yield* Effect.exit(Def.execute({ id: "a" }));
          return { exit, result: yield* settled(Def, yield* Def.executionId({ id: "a" })) };
        }),
      );
      expect(failsWith(exit, WorkflowFailed)).toBe(true);
      expect(rendered(result)).not.toContain(SECRET);
    }),
  );

  it.effect("an idempotencyKey that throws ends the execute span with the tag, not the message", () =>
    Effect.gen(function* () {
      const Def = defineWorkflow({
        name: fresh("key-throws"),
        payload: Payload,
        idempotencyKey: () => {
          throw new FakeDriverError(SECRET);
        },
      });
      const tracing = recordingTracing(false);
      const exit = yield* onEngine(
        Def.layer(() => Effect.void),
        Effect.exit(Def.execute({ id: "a" })),
        tracing.layer,
      );
      expect(Exit.isFailure(exit)).toBe(true);
      const spans = tracing.exported().filter((span) => span.name === `${Def._tag}.execute`);
      expect(spans).toHaveLength(1);
      expect(spans.map(everythingTheExporterShips).join("\n")).not.toContain(SECRET);

      // CONTROL: the same key through raw `Workflow.make` exports the secret on that span.
      const Raw = Workflow.make(fresh("raw-key-throws"), {
        payload: Payload,
        idempotencyKey: (): string => {
          throw new FakeDriverError(SECRET);
        },
      });
      const raw = recordingTracing(false);
      yield* onEngine(
        Raw.toLayer(() => Effect.void),
        Effect.exit(Raw.execute({ id: "a" })),
        raw.layer,
      );
      const rawSpans = raw.exported().filter((span) => span.name === `${Raw._tag}.execute`);
      expect(rawSpans.map(everythingTheExporterShips).join("\n")).toContain(SECRET);
    }),
  );

  it.effect("a payload its own refinement refuses dies as ClusterCallFailed, and no span carries the value", () =>
    Effect.gen(function* () {
      // A refinement whose message quotes the value, as a careless custom check does: what upstream's own
      // `<workflow>.execute` span ends with when the payload is checked inside it (measured: this test fails with
      // `execute` sealed only around upstream's call). `isMaxLength` alone is not enough: its message omits the value.
      const Checked = {
        id: Schema.String.check(Schema.makeFilter((value: string) => value.length <= 3 || `rejected ${value}`)),
      } as const;
      const Def = defineWorkflow({ name: fresh("checked-payload"), payload: Checked, idempotencyKey: ({ id }) => id });
      for (const [op, call] of [
        ["execute", (id: string) => Def.execute({ id }, { discard: true })],
        ["executionId", (id: string) => Def.executionId({ id })],
      ] as const) {
        const tracing = recordingTracing(true);
        const exit = yield* onEngine(
          Def.layer(() => Effect.void),
          Effect.exit(Effect.withSpan(call(SECRET), `Caller.${op}`)),
          tracing.layer,
        );
        expect(Exit.isFailure(exit) && exit.cause.reasons.map((reason) => reason._tag), op).toEqual(["Die"]);
        expect(Exit.isFailure(exit) && (exit.cause.reasons[0] as Cause.Die).defect, op).toBeInstanceOf(
          ClusterCallFailed,
        );
        const spans = tracing.exported();
        expect(
          spans.find((span) => span.name === `Caller.${op}`),
          `${op}: the caller's span was exported`,
        ).toBeDefined();
        for (const span of spans) expect(everythingTheExporterShips(span), `${op}: ${span.name}`).not.toContain(SECRET);
      }
    }),
  );

  it.effect("returns the body's value on success", () =>
    Effect.gen(function* () {
      const Def = defineWorkflow({
        name: fresh("succeeds"),
        payload: Payload,
        idempotencyKey: ({ id }) => id,
        success: Schema.String,
      });
      expect(
        yield* onEngine(
          Def.layer(({ id }) => Effect.succeed(`ok:${id}`)),
          Def.execute({ id: "a" }),
        ),
      ).toBe("ok:a");
    }),
  );
});

describe("defineWorkflow's operations are sealed at the call boundary", () => {
  it.effect("an engine operation that dies reaches the caller as ClusterCallFailed; an interrupt stays one", () =>
    Effect.gen(function* () {
      const Def = defineWorkflow({ name: fresh("call-boundary"), payload: Payload, idempotencyKey: ({ id }) => id });
      const Dying = Layer.effect(
        WorkflowEngine.WorkflowEngine,
        Effect.gen(function* () {
          const engine = yield* WorkflowEngine.WorkflowEngine;
          return { ...engine, poll: () => Effect.die(new FakeDriverError(SECRET)) } as typeof engine;
        }),
      ).pipe(Layer.provide(WorkflowTestLive));
      const died = yield* Effect.exit(Def.poll("exec-1")).pipe(Effect.provide(Dying));
      expect(Exit.isFailure(died) && died.cause.reasons.map((reason) => reason._tag)).toEqual(["Die"]);
      expect(Exit.isFailure(died) && (died.cause.reasons[0] as Cause.Die).defect).toBeInstanceOf(ClusterCallFailed);
      expect(Exit.isFailure(died) && Cause.pretty(died.cause)).not.toContain(SECRET);

      const Interrupted = Layer.effect(
        WorkflowEngine.WorkflowEngine,
        Effect.gen(function* () {
          const engine = yield* WorkflowEngine.WorkflowEngine;
          return { ...engine, poll: () => Effect.interrupt } as typeof engine;
        }),
      ).pipe(Layer.provide(WorkflowTestLive));
      const interrupted = yield* Effect.exit(Def.poll("exec-1")).pipe(Effect.provide(Interrupted));
      expect(Exit.isFailure(interrupted) && Cause.hasInterruptsOnly(interrupted.cause)).toBe(true);
    }),
  );
});

describe("defineWorkflow refuses what would register an unsealed body", () => {
  it("refuses, at compile time, a body that needs a Scope", () => {
    const Def = defineWorkflow({ name: fresh("needs-scope"), payload: Payload, idempotencyKey: ({ id }) => id });
    // @ts-expect-error: the body requires Scope; wrap scoped work in Effect.scoped inside the body.
    const refused = Def.layer(() => Effect.addFinalizer(() => Effect.void));
    expect(refused).toBeDefined();
  });

  it("refuses withCompensation, annotations and upstream's toLayer", () => {
    const Def = defineWorkflow({ name: fresh("refusals"), payload: Payload, idempotencyKey: ({ id }) => id });
    const withCompensation = Def.withCompensation as unknown as (effect: unknown, compensation: unknown) => unknown;
    const annotate = Def.annotate as unknown as (key: unknown, value: unknown) => unknown;
    const annotateMerge = Def.annotateMerge as unknown as (context: unknown) => unknown;
    const toLayer = Def.toLayer as unknown as (body: unknown) => unknown;

    expect(() => withCompensation(Effect.void, () => Effect.void)).toThrow(/withCompensation/);
    expect(() => annotate(Workflow.CaptureDefects, false)).toThrow(/cannot be annotated/);
    expect(() => annotateMerge(Context.make(Workflow.SuspendOnFailure, true))).toThrow(/cannot be annotated/);
    expect(() => toLayer(() => Effect.void)).toThrow(/use \.layer\(body\)/);
  });

  it("is a Workflow: the definition alone starts, polls and interrupts, with WorkflowFailed as its error", () => {
    const Def = defineWorkflow({ name: fresh("shape"), payload: Payload, idempotencyKey: ({ id }) => id });
    expect(Def.errorSchema).toBe(WorkflowFailed);
    for (const method of ["execute", "poll", "interrupt", "resume", "executionId", "layer"] as const) {
      expect(typeof Def[method]).toBe("function");
    }
  });
});
