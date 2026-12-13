/**
 * THE CHECK ON THE PROCESSOR `ObservabilityLive` INSTALLS (REQ-044).
 *
 * The composition is not an expression in a layer: it is `makeSpanProcessor` in `exporters.ts`,
 * `makeObservabilityLayer` calls exactly that, and this file drives that function. Deleting the wrapper fails
 * here, in the unit project, with no database and no collector.
 *
 * Every span here is a real SDK span ended by Effect's real tracer: each test runs an effect under
 * `@effect/opentelemetry`'s `NodeSdk.layer`, so the failure reaches the span exactly as in production, through
 * `Cause.prettyErrors(…, { includeCauseInStack: true })` into `recordException` and `setStatus`.
 */

import * as NodeSdk from "@effect/opentelemetry/NodeSdk";
import { describe, expect, it } from "@effect/vitest";
import { makeSpanProcessor, makeTraceExporter } from "@kernel/observability/exporters";
import {
  isClusterLibrarySpan,
  isLibrarySqlSpan,
  isModelLibrarySpan,
  LIBRARY_SPAN_NAMES,
  redactingSpanProcessor,
} from "@kernel/observability/spans/redactingSpanProcessor";
import {
  AlwaysOffSampler,
  createAlwaysRecordSampler,
  type ReadableSpan,
  type Sampler,
  type SpanProcessor,
} from "@opentelemetry/sdk-trace";
import { Effect, Layer, Logger, Schema } from "effect";
import { ClusterError } from "effect/cluster";
import { MigrationError } from "effect/sql/Migrator";
import { SqlError, UnknownError } from "effect/sql/SqlError";
import { Workflow, WorkflowEngine } from "effect/workflow";

// ─── Two real failures ──────────────────────────────────────────────────────

/**
 * A stand-in for a bound parameter, asserted on by value. `drizzle.operation`'s real exception message is
 * `EffectDrizzleQueryError.message`, a getter returning `Failed query: ${query}\nparams: ${params}`.
 */
const SECRET = "SPANPROC_SECRET-sk-live-b73d0a41";
const STATEMENT = `Failed query: insert into "record"."events" ("payload") values ($1)\nparams: ${SECRET}`;

/** drizzle's error, message getter and all. */
class EffectDrizzleQueryError extends Error {
  constructor() {
    super();
    this.name = "EffectDrizzleQueryError";
    Object.defineProperty(this, "message", { get: () => STATEMENT, enumerable: false, configurable: true });
  }
}
const drizzleFailure = Effect.die(new EffectDrizzleQueryError());

/**
 * The cluster's storage failure, built as upstream builds it, from the real classes: pg's error is
 * `Object.assign(new Error(fields.message), fields)` (`@effect/sql-pg`); a 22P02 quotes the offending literal,
 * here the composite primary key `Workflow/<name>/<executionId>/run/`; `classifySqlState` files 22P02 under
 * `UnknownError`; every `SqlMessageStorage` method ends in `PersistenceError.refail`; and `engine.poll` ends in
 * `Effect.orDie`.
 *
 * The planted value is not the `executionId` attribute (`exec-1`), so a whole-span sweep is exact.
 */
const PLANTED = "PLANTED-SECRET-7f3a-unit";
const PG_MESSAGE = `invalid input syntax for type uuid: "Workflow/Unit/Workflow/${PLANTED}/run/"`;
const storageFailure: Effect.Effect<never> = Effect.fail(
  new SqlError({
    reason: new UnknownError({
      cause: Object.assign(new Error(PG_MESSAGE), { code: "22P02", severity: "ERROR", routine: "string_to_uuid" }),
      message: "PgConnection: Query failed",
      operation: "query",
    }),
  }),
).pipe(ClusterError.PersistenceError.refail, Effect.orDie);

const PERSISTENCE_ERROR = "~effect/cluster/ClusterError/PersistenceError";

/**
 * A workflow engine whose storage is down: upstream's in-memory engine with the four storage-touching
 * operations replaced by `storageFailure`. The spans come from upstream's own `Workflow.execute` / `.poll` /
 * `.interrupt` / `.resume`, so their names and attributes are upstream's.
 */
const StorageDownEngine = Layer.effect(
  WorkflowEngine.WorkflowEngine,
  Effect.gen(function* () {
    const engine = yield* WorkflowEngine.WorkflowEngine;
    return {
      ...engine,
      execute: () => storageFailure,
      poll: () => storageFailure,
      interrupt: () => storageFailure,
      resume: () => storageFailure,
    } as typeof engine;
  }),
).pipe(Layer.provide(WorkflowEngine.layerMemory));

// Raw `Workflow.make` on purpose: this package cannot import `@kernel/durable`, and the spans under test are
// upstream's whichever constructor built the definition.
const UnitWorkflow = Workflow.make("Unit/Workflow", {
  payload: { id: Schema.String },
  idempotencyKey: ({ id }) => id,
});
const onStorageDown = <A, E>(effect: Effect.Effect<A, E, WorkflowEngine.WorkflowEngine>) =>
  Effect.provide(effect, StorageDownEngine);

/**
 * A span carrying exactly what upstream writes on one it opens, ending with `failure`. For the spans no
 * workflow method opens: entity RPC server and client spans, a step, the engine's own, `Entity/keepAlive` and
 * `DurableQueue/<name>/process`.
 */
const spanLike = (
  name: string,
  attributes: Record<string, unknown>,
  failure: Effect.Effect<never> = storageFailure,
  kind?: "server" | "client",
) => failure.pipe(Effect.withSpan(name, kind === undefined ? { attributes } : { attributes, kind }));

const CRON_ATTRIBUTES = {
  "rpc.system.name": "effect_rpc",
  "rpc.method": "run",
  "entity.type": "ClusterCron/unit-cron",
  "entity.id": "2026-12-05T00:00:00.000Z",
} as const;

/**
 * The attributes `effect/sql` puts on every statement span. `postgres` is what `Statement.spanName` produces on
 * a default connection: the span is named by the database, so it can be any string.
 */
const STATEMENT_ATTRIBUTES = {
  "effect.sql.method": "execute",
  "db.query.text": 'insert into "record"."events" ("payload") values ($1)',
} as const;

// ─── A real tracer, and what it hands its processors ────────────────────────

/** A terminal processor that keeps every span it is handed: what the OTLP exporter would ship. */
const recorder = () => {
  const ended: Array<ReadableSpan> = [];
  const processor: SpanProcessor = {
    onStart: () => {},
    onEnd: (span) => {
      ended.push(span);
    },
    forceFlush: () => Promise.resolve(),
    shutdown: () => Promise.resolve(),
  };
  return { ended, processor };
};

/** Runs `effect` (its failure expected and swallowed) under a real tracer provider with `processors`, in order. */
const traceThrough = (
  processors: ReadonlyArray<SpanProcessor>,
  effect: Effect.Effect<unknown, unknown>,
  sampler?: Sampler,
): Promise<void> =>
  Effect.runPromise(
    Effect.asVoid(Effect.exit(effect)).pipe(
      Effect.provide(
        NodeSdk.layer(() => ({
          resource: { serviceName: "redactingSpanProcessor.test" },
          spanProcessor: processors,
          ...(sampler === undefined ? {} : { tracerConfig: { sampler } }),
        })),
      ),
    ),
  );

/** The spans `effect` ends, as a delegate behind `redactingSpanProcessor` receives them. */
const redacted = async (effect: Effect.Effect<unknown, unknown>) => {
  const terminal = recorder();
  await traceThrough([redactingSpanProcessor(terminal.processor)], effect);
  return terminal.ended;
};

/** The spans `effect` ends with no redaction at all: the control. */
const unredacted = async (effect: Effect.Effect<unknown, unknown>) => {
  const terminal = recorder();
  await traceThrough([terminal.processor], effect);
  return terminal.ended;
};

/**
 * `makeSpanProcessor` builds a real `BatchSpanProcessor` around a real OTLP exporter, which must not be exported
 * to. So the provider records every span but samples none: the SDK still runs every processor's `onEnd`, the batch
 * processor drops an unsampled span, and the redaction, which runs before its delegate and mutates in place, is
 * visible to the recorder after it.
 */
const throughMakeSpanProcessor = async (effect: Effect.Effect<unknown, unknown>) => {
  const terminal = recorder();
  await traceThrough(
    [makeSpanProcessor(makeTraceExporter("http://127.0.0.1:9")), terminal.processor],
    effect,
    createAlwaysRecordSampler(new AlwaysOffSampler()),
  );
  for (const span of terminal.ended) expect(span.spanContext().traceFlags & 1, "unsampled: never exported").toBe(0);
  return terminal.ended;
};

const only = (spans: ReadonlyArray<ReadableSpan>, name: string): ReadableSpan => {
  const named = spans.filter((span) => span.name === name);
  expect(
    named.map((span) => span.name),
    `exactly one ${name}`,
  ).toEqual([name]);
  return named[0] as ReadableSpan;
};

/** Everything an exported span carries, as one string. */
const rendered = (span: ReadableSpan): string =>
  [span.name, span.status.message ?? "", JSON.stringify(span.attributes), JSON.stringify(span.events)].join("\n");

const exceptionOf = (span: ReadableSpan) => span.events.find((event) => event.name === "exception")?.attributes ?? {};

/** The rule every scrubbed span satisfies: no driver text, the type kept, the status message now that type. */
const expectScrubbed = (span: ReadableSpan, type: string) => {
  expect(rendered(span), span.name).not.toContain(PLANTED);
  expect(rendered(span), span.name).not.toContain(SECRET);
  expect(rendered(span), span.name).not.toContain("invalid input syntax");
  expect(rendered(span), span.name).not.toContain("PgConnection");
  expect(rendered(span), span.name).not.toContain("Failed query");
  expect(exceptionOf(span)["exception.type"], span.name).toBe(type);
  expect(exceptionOf(span)["exception.message"], span.name).toBeUndefined();
  expect(exceptionOf(span)["exception.stacktrace"], span.name).toBeUndefined();
  expect(span.status.message, span.name).toBe(type);
  // `2` is `SpanStatusCode.ERROR`.
  expect(span.status.code, span.name).toBe(2);
};

// ─── The composition ────────────────────────────────────────────────────────

describe("makeSpanProcessor, the processor ObservabilityLive installs", () => {
  /** Mutation check: drop `redactingSpanProcessor(...)` from `exporters.ts` and this fails on the planted string. */
  it("redacts the statement out of a library span before it can be exported", async () => {
    const span = only(
      await throughMakeSpanProcessor(drizzleFailure.pipe(Effect.withSpan("drizzle.operation"))),
      "drizzle.operation",
    );
    expect(rendered(span)).not.toContain(SECRET);
    expect(rendered(span)).not.toContain("Failed query");
    expect(exceptionOf(span)["exception.type"]).toBe("EffectDrizzleQueryError");
    expect(span.status.message).toBe("EffectDrizzleQueryError");
    expect(span.status.code).toBe(2);
    // Control: the same span with no processor leaks the statement and its parameter.
    const control = only(
      await unredacted(drizzleFailure.pipe(Effect.withSpan("drizzle.operation"))),
      "drizzle.operation",
    );
    expect(rendered(control), "control: unredacted it leaks").toContain(SECRET);
  });

  /**
   * Effect's `causePrettyError` copies a defect's `name` into `exception.type`, and a `name` can be caller data.
   * On a matched span an unbounded type becomes `"UnknownError"`, on the event and in the status message.
   */
  it("replaces an exception.type that is not a bounded type name", async () => {
    const named = Effect.die(Object.assign(new Error("m"), { name: `sk-live: ${SECRET}` })).pipe(
      Effect.withSpan("drizzle.operation"),
    );
    const control = only(await unredacted(named), "drizzle.operation");
    expect(String(exceptionOf(control)["exception.type"]), "control: the name reaches exception.type").toContain(
      SECRET,
    );
    const span = only(await throughMakeSpanProcessor(named), "drizzle.operation");
    expect(rendered(span)).not.toContain(SECRET);
    expect(exceptionOf(span)["exception.type"]).toBe("UnknownError");
    expect(span.status.message).toBe("UnknownError");
    expect(span.status.code).toBe(2);
  });

  it("does it for every name in LIBRARY_SPAN_NAMES", async () => {
    for (const name of LIBRARY_SPAN_NAMES) {
      const span = only(await throughMakeSpanProcessor(drizzleFailure.pipe(Effect.withSpan(name))), name);
      expect(rendered(span), name).not.toContain(SECRET);
    }
  });

  it("redacts a statement span by attribute when its name is a database, not `sql.execute`", async () => {
    const span = only(
      await throughMakeSpanProcessor(spanLike("postgres", STATEMENT_ATTRIBUTES, drizzleFailure)),
      "postgres",
    );
    expect(isLibrarySqlSpan(span)).toBe(true);
    expect(rendered(span)).not.toContain(SECRET);
    expect(span.status.message).toBe("EffectDrizzleQueryError");
  });

  /**
   * The scoring model's spans (`DecisionModel.decide`, `.decideSettled`) carry no attribute; the name prefix is the
   * only key. A synthetic span with that name stands in here (no `effect/ai` value in this file); the library's real
   * decision spans are proven in `packages/kernel/test/gateway/decisionSpanRedaction.test.ts`.
   */
  it("redacts a span named DecisionModel.decideSettled, matched by its prefix alone", async () => {
    const decision = drizzleFailure.pipe(Effect.withSpan("DecisionModel.decideSettled"));
    const control = only(await unredacted(decision), "DecisionModel.decideSettled");
    expect(rendered(control), "control: unredacted it leaks").toContain(SECRET);
    expect(isModelLibrarySpan(control), "no attribute, matched by the prefix").toBe(true);
    const span = only(await throughMakeSpanProcessor(decision), "DecisionModel.decideSettled");
    expect(rendered(span)).not.toContain(SECRET);
    expect(exceptionOf(span)["exception.type"]).toBe("EffectDrizzleQueryError");
    expect(span.status.message).toBe("EffectDrizzleQueryError");
    expect(span.status.code).toBe(2);
  });

  it("redacts a cluster library span too", async () => {
    const span = only(await throughMakeSpanProcessor(onStorageDown(UnitWorkflow.poll("exec-1"))), "Unit/Workflow.poll");
    expectScrubbed(span, PERSISTENCE_ERROR);
  });
});

describe("redactingSpanProcessor", () => {
  it("hands the delegate the SAME span, redacted, not a copy", async () => {
    // A spy before the wrapper sees the object the SDK ends; the delegate must receive that object.
    const spy = recorder();
    const terminal = recorder();
    await traceThrough(
      [spy.processor, redactingSpanProcessor(terminal.processor)],
      drizzleFailure.pipe(Effect.withSpan("drizzle.operation")),
    );
    expect(terminal.ended).toHaveLength(1);
    // Identity, not deep equality: a copy would redact our view and export the original.
    expect(terminal.ended[0]).toBe(spy.ended[0]);
    expect(rendered(terminal.ended[0] as ReadableSpan)).not.toContain(SECRET);
  });

  it("redacts the STATUS message too, replacing it with the tag", async () => {
    const control = only(await unredacted(spanLike("postgres", STATEMENT_ATTRIBUTES, drizzleFailure)), "postgres");
    expect(control.status.message).toBe(STATEMENT);
    const span = only(await redacted(spanLike("postgres", STATEMENT_ATTRIBUTES, drizzleFailure)), "postgres");
    expect(span.status.message).toBe("EffectDrizzleQueryError");
    expect(span.status.code).toBe(2);
  });

  it("covers sql.transaction, which ends with whatever the transaction body failed with", async () => {
    const control = only(await unredacted(drizzleFailure.pipe(Effect.withSpan("sql.transaction"))), "sql.transaction");
    expect(rendered(control), "control: unredacted it leaks").toContain(SECRET);
    const span = only(await redacted(drizzleFailure.pipe(Effect.withSpan("sql.transaction"))), "sql.transaction");
    expect(rendered(span)).not.toContain(SECRET);
    expect(span.status.message).toBe("EffectDrizzleQueryError");
    expect(span.status.code).toBe(2);
  });

  it("keeps exception.type and every ordinary attribute", async () => {
    const span = only(await redacted(spanLike("postgres", STATEMENT_ATTRIBUTES, drizzleFailure)), "postgres");
    const attributes = exceptionOf(span);
    expect(attributes["exception.type"]).toBe("EffectDrizzleQueryError");
    expect(attributes["exception.message"]).toBeUndefined();
    expect(attributes["exception.stacktrace"]).toBeUndefined();
    // `status.code` stays ERROR. A scrubber that rebuilt the status would turn every failing library span green,
    // and error-rate panels and alerts read this field.
    expect(span.status.code).toBe(2);
    // `db.query.text` is parameterised SQL and the per-statement latency signal these spans exist for.
    expect(span.attributes["db.query.text"]).toContain("$1");
    expect(span.ended).toBe(true);
  });

  it("covers Migrator.run, by the migrator's own attribute", async () => {
    const migrationFailure = Effect.die(
      new SqlError({
        reason: new UnknownError({
          cause: Object.assign(new Error(`cluster storage refused: ${PLANTED}`), { code: "P0001" }),
          message: "PgConnection: Query failed",
          operation: "query",
        }),
      }),
    );
    const migrator = spanLike("Migrator.run", { "effect.sql.migrator.table": "cluster_migrations" }, migrationFailure);
    const control = only(await unredacted(migrator), "Migrator.run");
    expect(rendered(control), "control: unredacted it leaks").toContain(PLANTED);
    expect(isLibrarySqlSpan(control)).toBe(true);
    const span = only(await redacted(migrator), "Migrator.run");
    expectScrubbed(span, String(exceptionOf(control)["exception.type"]));
    expect(span.attributes["effect.sql.migrator.table"]).toBe("cluster_migrations");
  });

  /** `Migrator <id>_<name>` carries no attribute at all, so it is matched by the upstream-authored prefix. */
  it("covers a migration's own span, Migrator <id>_<name>, by its upstream-authored prefix", async () => {
    const bodyFailure = Effect.fail(
      new MigrationError({
        kind: "Failed",
        message: 'Migration "1_create_tables" failed',
        cause: new SqlError({
          reason: new UnknownError({
            cause: Object.assign(new Error(`cluster index refused: ${PLANTED}`), { code: "P0001" }),
            message: "PgConnection: Query failed",
            operation: "query",
          }),
        }),
      }),
    );
    const migration = bodyFailure.pipe(Effect.withSpan("Migrator 1_create_tables"));
    const control = only(await unredacted(migration), "Migrator 1_create_tables");
    expect(control.attributes, "upstream writes no attribute: only the name can match").toEqual({});
    expect(rendered(control), "control: unredacted it leaks through the MigrationError's cause").toContain(PLANTED);
    const span = only(await redacted(migration), "Migrator 1_create_tables");
    expectScrubbed(span, String(exceptionOf(control)["exception.type"]));
    // The prefix is the name upstream writes, space included: not a name shape that catches ours.
    expect(isLibrarySqlSpan({ name: "MigratorService.run", attributes: {} })).toBe(false);
    expect(isLibrarySqlSpan({ name: "Migrations.list", attributes: {} })).toBe(false);
  });

  /**
   * The control on the matcher: a span the kernel owns comes through untouched, message and all. The same
   * failure and the same processor; the only difference is the name, which shows the assertions above are not
   * vacuous.
   */
  it("leaves a span we own alone, message and all", async () => {
    const span = only(await redacted(drizzleFailure.pipe(Effect.withSpan("Record.append"))), "Record.append");
    expect(span.status.message).toBe(STATEMENT);
    expect(span.status.code).toBe(2);
    expect(exceptionOf(span)["exception.message"]).toBe(STATEMENT);
    expect(rendered(span)).toContain(SECRET);
  });
});

// ─── The cluster and workflow library spans ─────────────────────────────────

describe("redactingSpanProcessor, the cluster and workflow library spans", () => {
  it("scrubs the exception event and status message of a <workflow>.poll span that ended with a PersistenceError", async () => {
    // Control: unredacted, upstream's own `.poll` span exports pg's message through the cause chain of
    // `exception.stacktrace`, and the SQL rule does not match it.
    const leaking = only(await unredacted(onStorageDown(UnitWorkflow.poll("exec-1"))), "Unit/Workflow.poll");
    expect(String(exceptionOf(leaking)["exception.stacktrace"])).toContain(PG_MESSAGE);
    expect(rendered(leaking)).toContain(PLANTED);
    expect(isLibrarySqlSpan(leaking)).toBe(false);
    expect(isClusterLibrarySpan(leaking)).toBe(true);

    const span = only(await redacted(onStorageDown(UnitWorkflow.poll("exec-1"))), "Unit/Workflow.poll");
    expectScrubbed(span, PERSISTENCE_ERROR);
  });

  it("scrubs <workflow>.interrupt, <workflow>.resume, <workflow>.execute and ClusterCron/<name>.run the same way", async () => {
    const cases = [
      ["Unit/Workflow.interrupt", onStorageDown(UnitWorkflow.interrupt("exec-1"))],
      ["Unit/Workflow.resume", onStorageDown(UnitWorkflow.resume("exec-1"))],
      ["Unit/Workflow.execute", onStorageDown(UnitWorkflow.execute({ id: "run-1" }))],
      ["ClusterCron/unit-cron.run", spanLike("ClusterCron/unit-cron.run", CRON_ATTRIBUTES, storageFailure, "server")],
    ] as const;
    for (const [name, effect] of cases) {
      expect(rendered(only(await unredacted(effect), name)), `control: ${name} leaks unredacted`).toContain(PLANTED);
      expectScrubbed(only(await redacted(effect), name), PERSISTENCE_ERROR);
    }
  });

  it("and every other span the cluster opens around storage: client RPC, step, engine, keepAlive, queue", async () => {
    const cases = [
      ["Workflow/Unit/Workflow.client.run", { "rpc.system.name": "effect_rpc", "rpc.method": "run" }],
      [
        "Workflow/Unit/Workflow.run",
        { ...CRON_ATTRIBUTES, "entity.type": "Workflow/Unit/Workflow", "entity.id": "exec-1" },
      ],
      ["send-mail", { executionId: "exec-1" }],
      ["WorkflowEngine.deferredDone", { name: "approval", executionId: "exec-1" }],
      ["Entity/keepAlive", { enabled: true }],
      ["DurableQueue/mail/process", { id: "item-1" }],
    ] as const;
    for (const [name, attributes] of cases) {
      expect(rendered(only(await unredacted(spanLike(name, attributes)), name)), `control: ${name}`).toContain(PLANTED);
      expectScrubbed(only(await redacted(spanLike(name, attributes)), name), PERSISTENCE_ERROR);
    }
  });

  /**
   * The control on the matcher: the rule is not "everything", and it is not a name shape. A span it does not
   * match keeps whatever it ended with. This is not the production shape: a kernel span around a cluster call
   * ends with the durable package's field-free tag, not with this `PersistenceError`.
   */
  it("does not scrub a span it does not match, whatever it ended with", async () => {
    const span = only(await redacted(spanLike("SomeHandler.op", { "run.id": "exec-1" })), "SomeHandler.op");
    expect(isClusterLibrarySpan(span)).toBe(false);
    expect(isLibrarySqlSpan(span)).toBe(false);
    expect(String(exceptionOf(span)["exception.stacktrace"])).toContain(PG_MESSAGE);
    expect(rendered(span)).toContain(PLANTED);
    expect(span.status.code).toBe(2);
  });

  it("keeps the span's name, timing, parent and non-failure attributes", async () => {
    // A spy before the wrapper snapshots what the SDK ended; the delegate's view must match it in everything but
    // the failure text.
    const snapshot = (span: ReadableSpan) => ({
      name: span.name,
      kind: span.kind,
      startTime: span.startTime,
      endTime: span.endTime,
      duration: span.duration,
      attributes: { ...span.attributes },
      parentSpanId: span.parentSpanContext?.spanId,
      statusCode: span.status.code,
      ended: span.ended,
      type: exceptionOf(span)["exception.type"],
    });
    const before: Array<ReturnType<typeof snapshot>> = [];
    const spy: SpanProcessor = { ...recorder().processor, onEnd: (span) => void before.push(snapshot(span)) };
    const terminal = recorder();
    await traceThrough(
      [spy, redactingSpanProcessor(terminal.processor)],
      Effect.all([
        Effect.exit(onStorageDown(UnitWorkflow.poll("exec-1"))),
        Effect.exit(spanLike("ClusterCron/unit-cron.run", CRON_ATTRIBUTES, storageFailure, "server")),
      ]).pipe(Effect.withSpan("parent")),
    );

    for (const name of ["Unit/Workflow.poll", "ClusterCron/unit-cron.run"]) {
      const span = only(terminal.ended, name);
      expect(snapshot(span), name).toEqual(before.find((seen) => seen.name === name));
      expect(span.parentSpanContext?.spanId, `${name} keeps its parent`).toBe(
        only(terminal.ended, "parent").spanContext().spanId,
      );
      expectScrubbed(span, PERSISTENCE_ERROR);
    }
    expect(only(terminal.ended, "Unit/Workflow.poll").attributes).toEqual({ executionId: "exec-1" });
    expect(only(terminal.ended, "ClusterCron/unit-cron.run").attributes).toEqual(CRON_ATTRIBUTES);
  });

  /**
   * A failed cron tick is logged by `ClusterCron` itself (`Effect.tapCause(Effect.logWarning)`) and the run span
   * exits with success. Under Effect's `tracerLogger` that log becomes a span event whose `effect.cause` attribute
   * is `Cause.pretty`. `ObservabilityLive` does not install `tracerLogger` (`loggerCauseRedaction.test.ts`); this is
   * the processor's second line, on the matched spans only.
   */
  it("strips a tracerLogger event's effect.cause from a matched span", async () => {
    const tick = storageFailure.pipe(
      Effect.tapCause(Effect.logWarning),
      Effect.catchCause(() => Effect.void),
      Effect.withSpan("ClusterCron/unit-cron.run", { attributes: CRON_ATTRIBUTES, kind: "server" }),
      Effect.provide(Logger.layer([Logger.tracerLogger])),
    );
    const leaking = only(await unredacted(tick), "ClusterCron/unit-cron.run");
    expect(JSON.stringify(leaking.events)).toContain(PLANTED);
    expect(leaking.events.some((event) => event.attributes !== undefined && "effect.cause" in event.attributes)).toBe(
      true,
    );

    const span = only(await redacted(tick), "ClusterCron/unit-cron.run");
    expect(rendered(span)).not.toContain(PLANTED);
    expect(span.events.length, "the event is kept, its cause is not").toBe(leaking.events.length);
    expect(span.events.some((event) => event.attributes !== undefined && "effect.cause" in event.attributes)).toBe(
      false,
    );
  });
});

// ─── The model rule over this file's corpus ─────────────────────────────────

/**
 * The model rule (`isModelLibrarySpan`, `modelSpanRedaction.test.ts`) must match no span outside the model spans.
 * Every span this file's corpus produces is run through it.
 */
describe("the model rule matches nothing in the SQL, cluster and kernel-owned corpus", () => {
  it("isModelLibrarySpan is false for every span this file ends, and the other two rules still match theirs", async () => {
    const migrationFailure = Effect.die(new Error(`refused: ${PLANTED}`));
    const corpus: ReadonlyArray<Effect.Effect<unknown, unknown>> = [
      ...[...LIBRARY_SPAN_NAMES].map((name) => drizzleFailure.pipe(Effect.withSpan(name))),
      spanLike("postgres", STATEMENT_ATTRIBUTES, drizzleFailure),
      spanLike("Migrator.run", { "effect.sql.migrator.table": "cluster_migrations" }, migrationFailure),
      migrationFailure.pipe(Effect.withSpan("Migrator 1_create_tables")),
      onStorageDown(UnitWorkflow.poll("exec-1")),
      onStorageDown(UnitWorkflow.interrupt("exec-1")),
      onStorageDown(UnitWorkflow.resume("exec-1")),
      onStorageDown(UnitWorkflow.execute({ id: "run-1" })),
      spanLike("ClusterCron/unit-cron.run", CRON_ATTRIBUTES, storageFailure, "server"),
      spanLike("Workflow/Unit/Workflow.client.run", { "rpc.system.name": "effect_rpc", "rpc.method": "run" }),
      spanLike("send-mail", { executionId: "exec-1" }),
      spanLike("Entity/keepAlive", { enabled: true }),
      spanLike("DurableQueue/mail/process", { id: "item-1" }),
      drizzleFailure.pipe(Effect.withSpan("Record.append")),
      spanLike("SomeHandler.op", { "run.id": "exec-1" }),
    ];
    const spans: Array<ReadableSpan> = [];
    for (const effect of corpus) spans.push(...(await unredacted(effect)));
    expect(spans.length, "the corpus is not vacuous").toBeGreaterThanOrEqual(corpus.length);
    for (const span of spans) {
      expect(isModelLibrarySpan(span), span.name).toBe(false);
    }
    expect(spans.filter((span) => isLibrarySqlSpan(span)).length).toBeGreaterThan(0);
    expect(spans.filter((span) => isClusterLibrarySpan(span)).length).toBeGreaterThan(0);
  });
});
