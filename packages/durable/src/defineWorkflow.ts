import { type Context, Effect, type Layer, Schema, type Scope } from "effect";
import { Workflow, type WorkflowEngine } from "effect/workflow";
import { WorkflowFailed } from "./errors.js";
import { type ScopeFree, seal, sealDefects } from "./seal.js";

/**
 * A workflow defined through `defineWorkflow`: a real `Workflow` (`execute`, `poll`, `interrupt`, `resume`,
 * `executionId`, and usable wherever upstream wants a `Workflow.Any`) whose error is `WorkflowFailed` and nothing
 * else. Its handler is `layer(body)`, which seals the body it is given.
 *
 * `toLayer` is typed `never` and throws: upstream's registers whatever body it is given, and the sealed one needs a
 * different signature (any error in, `ScopeFree`), which an override of `toLayer` cannot have and still be a
 * `Workflow`.
 *
 * `annotate` and `annotateMerge` throw: they would return a raw `Workflow` whose `toLayer` registers an unsealed
 * body, and their purpose here would be to change `CaptureDefects` or `SuspendOnFailure`, which stay at their
 * defaults. `withCompensation` throws too (see below).
 *
 * Its OPERATIONS (`execute`, `poll`, `interrupt`, `resume`, `executionId`) are upstream's, sealed at the call
 * boundary: any defect they end in reaches the caller as the field-free `ClusterCallFailed` (`sealDefects`), while a
 * typed `WorkflowFailed`, a polled value and an interrupt pass unchanged. `execute` and `executionId` check the
 * payload against its own Schema FIRST, outside every upstream span (upstream checks it inside its
 * `<workflow>.execute` span, which would end with a `SchemaError` quoting the value): a refused payload is a defect,
 * sealed as `ClusterCallFailed`, before any engine call and with no span carrying it.
 *
 * The body may not require a `Scope` (`ScopeFree`), and a span opened inside it ends before the seal: the same two
 * limits as `defineStep`, documented there.
 */
export interface DefinedWorkflow<
  Name extends string,
  Payload extends Workflow.AnyStructSchema,
  Success extends Schema.Top,
> extends Workflow.Workflow<Name, Payload, Success, typeof WorkflowFailed> {
  /**
   * THE workflow's handler: registers `execute` as its body, sealed with `seal("workflow", …)`. Any failure or
   * defect, raised in a step or outside one, or thrown while the body is being built, reaches the engine as
   * `WorkflowFailed`; interrupts and suspension pass through untouched.
   *
   * WORKER ONLY. The server starts, polls, interrupts and resumes through the definition alone.
   */
  readonly layer: <R>(
    execute: (
      payload: Payload["Type"],
      executionId: string,
    ) => Effect.Effect<Success["Type"], unknown, R> & ScopeFree<R>,
  ) => Layer.Layer<
    never,
    never,
    | WorkflowEngine.WorkflowEngine
    | Exclude<
        R,
        WorkflowEngine.WorkflowEngine | WorkflowEngine.WorkflowInstance | Workflow.Execution<Name> | Scope.Scope
      >
    | Payload["DecodingServices"]
    | Payload["EncodingServices"]
    | Success["DecodingServices"]
    | Success["EncodingServices"]
  >;
  /** Refused, and throws: use `layer`. See the interface's doc. */
  readonly toLayer: never;
  /** Refused: see the interface's doc. Throws. */
  annotate<I, S>(key: Context.Key<I, S>, value: S): never;
  /** Refused: see the interface's doc. Throws. */
  annotateMerge<I>(annotations: Context.Context<I>): never;
  /**
   * Refused, and throws. A compensation runs when the workflow's own scope closes, after the seal, so one that dies
   * would be stored beside `WorkflowFailed`. Add a sealed version here when a workflow needs one.
   */
  readonly withCompensation: never;
}

/**
 * Defines a durable workflow: its name, its payload and its idempotency key (the DEFINITION, which the server and
 * the worker both import) and, separately, through the returned value's `layer(body)`, its HANDLER, which only the
 * worker builds (INV-4, AD-4).
 *
 * Why the body is sealed and not only its steps: a defect raised in a workflow body outside any step is folded by
 * `CaptureDefects` into the execution's stored result, message and cause chain verbatim. Sealed, the execution's
 * result holds `{"_tag":"WorkflowFailed"}`.
 *
 * - `name` is `name@major` (`receipt-job@1`). It is frozen once a database holds an execution of it: renaming it
 *   orphans every execution in flight.
 * - `payload` and `success` are Schemas, and the engine stores both as plain text. **Ids, counts and tags only**
 *   (INV-5): never a prompt, a model's output, an image or a person's data. Those live in the record, keyed by id.
 * - `idempotencyKey` derives the execution id. A repeated `execute` with the same key returns the FIRST execution.
 *   One that throws ends the `<workflow>.execute` span with `WorkflowFailed` and nothing of the throw.
 * - The body's value is encoded with `success` INSIDE the seal, so one its own Schema refuses (a refinement:
 *   `Schema.Int` given `1.5`) is `WorkflowFailed`, not a failed encode of the stored result.
 *
 * ```ts
 * // shared module, imported by the server and the worker; no body here
 * export const ReceiptJob = defineWorkflow({
 *   name: "receipt-job@1",
 *   payload: { jobId: Schema.String },
 *   idempotencyKey: ({ jobId }) => jobId,
 * });
 *
 * // worker-only module
 * export const ReceiptJobLive = ReceiptJob.layer(({ jobId }) => walk(jobId));
 *
 * // server
 * const executionId = yield* ReceiptJob.execute({ jobId }, { discard: true });
 * ```
 */
export const defineWorkflow = <
  const Name extends string,
  Fields extends Schema.Struct.Fields,
  Success extends Schema.Top = Schema.Void,
>(options: {
  readonly name: Name;
  readonly payload: Fields;
  readonly idempotencyKey: (payload: Schema.Struct.Type<Fields>) => string;
  readonly success?: Success | undefined;
}): DefinedWorkflow<Name, Schema.Struct<Fields>, Success> => {
  // A key that THROWS does so inside upstream's `<workflow>.execute` span, before that span carries an
  // `executionId`, so the export-time scrubber, which keys on that attribute, does not match it, and the throw's
  // message would be the span's. Replaced by the tag, like every other failure here.
  const idempotencyKey = (payload: Schema.Struct.Type<Fields>): string => {
    try {
      return options.idempotencyKey(payload);
    } catch {
      throw new WorkflowFailed();
    }
  };
  // The codec the execution's result is stored with. A value it refuses is sealed below rather than failing
  // upstream's encode of the result.
  const encodeSuccess = Schema.encodeUnknownEffect(Schema.toCodecJson(options.success ?? Schema.Void));

  const workflow = Workflow.make(options.name, {
    payload: options.payload,
    idempotencyKey,
    ...(options.success === undefined ? {} : { success: options.success }),
    error: WorkflowFailed,
  });

  // The prototype's `toLayer`, captured before the own property below shadows it. It registers whatever body it is
  // given; only the sealed `layer` ever reaches it.
  const register = workflow.toLayer;
  // Upstream's operations, captured the same way, and re-exposed sealed at the call boundary.
  type Operation = (...args: Array<unknown>) => Effect.Effect<unknown, unknown, unknown>;
  const sealedOperation = (operation: unknown) => ({
    value: (...args: Array<unknown>) => sealDefects((operation as Operation).apply(workflow, args)),
  });
  // The payload check upstream makes inside its own span, made here first, outside it. orDie: a refused payload is a
  // caller's bug, and `sealDefects` replaces the `SchemaError` with the field-free `ClusterCallFailed`.
  const payloadChecked = (operation: unknown) => ({
    value: (...args: Array<unknown>) =>
      sealDefects(
        Effect.orDie(workflow.payloadSchema.makeEffect(args[0] as never)).pipe(
          Effect.andThen(Effect.suspend(() => (operation as Operation).apply(workflow, args))),
        ),
      ),
  });
  const refuse = () => {
    throw new Error(
      `defineWorkflow(${options.name}): a defined workflow cannot be annotated; CaptureDefects and ` +
        "SuspendOnFailure stay at their defaults, and an annotated copy would register an unsealed body",
    );
  };
  const refuseCompensation = () => {
    throw new Error(
      `defineWorkflow(${options.name}): withCompensation is refused; a compensation runs after the seal, ` +
        "so one that dies would be stored beside WorkflowFailed",
    );
  };
  const refuseToLayer = () => {
    throw new Error(`defineWorkflow(${options.name}): use .layer(body), which seals the body; toLayer does not`);
  };

  Object.defineProperties(workflow, {
    toLayer: { value: refuseToLayer },
    layer: {
      value: (execute: (payload: unknown, executionId: string) => Effect.Effect<unknown, unknown, unknown>) =>
        register.call(workflow, (payload, executionId) =>
          // `suspend`, so a body that THROWS while being built is a defect, sealed like any other.
          Effect.suspend(() => execute(payload, executionId)).pipe(
            Effect.tap((value) => encodeSuccess(value)),
            seal("workflow", () => new WorkflowFailed()),
          ),
        ),
    },
    execute: payloadChecked(workflow.execute),
    poll: sealedOperation(workflow.poll),
    interrupt: sealedOperation(workflow.interrupt),
    resume: sealedOperation(workflow.resume),
    executionId: payloadChecked(workflow.executionId),
    annotate: { value: refuse },
    annotateMerge: { value: refuse },
    withCompensation: { value: refuseCompensation },
  });

  return workflow as unknown as DefinedWorkflow<Name, Schema.Struct<Fields>, Success>;
};
