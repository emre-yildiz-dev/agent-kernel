import type { Context } from "@opentelemetry/api";
import type { ReadableSpan, Span, SpanProcessor } from "@opentelemetry/sdk-trace";
import { ATTR_EXCEPTION_MESSAGE, ATTR_EXCEPTION_STACKTRACE, ATTR_EXCEPTION_TYPE } from "../attrs.js";
import { boundedTypeName } from "../errorTag.js";

/**
 * THE LIBRARY SPANS THE KERNEL DOES NOT CREATE AND CANNOT WRAP.
 *
 * Three families: SQL spans, cluster and workflow spans, and the model spans of `effect/ai`. Each is opened AND
 * closed by a library, so no combinator of ours is in its pipe and it ends with the library's raw error. A span
 * processor is the only place left to scrub it. Paths below are under `repos/effect/packages/` (4.2.0) and
 * `repos/drizzle-orm/drizzle-orm/src/` (1.0.0-rc.5).
 *
 * ─── THE SQL FAMILY ─────────────────────────────────────────────────────────
 *
 * | Span | Opened by | Ends with | Carries |
 * |---|---|---|---|
 * | `drizzle.operation` | `pg-core/effect/insert.ts`, INSERT only | `EffectDrizzleQueryError` | the SQL text |
 * | the statement span, named by `Statement.spanName` | `effect/src/sql/Statement.ts`, every statement | `SqlError` | pg's own message through the cause chain, which quotes the offending literal on 22P02 |
 * | `sql.transaction` | `Effect.useSpan` in `effect/src/sql/SqlClient.ts` | whatever the body failed with | the body's error verbatim |
 * | `Migrator.run` | `effect/src/sql/Migrator.ts`, attribute `effect.sql.migrator.table` | `SqlError` or `MigrationError` | pg's message in the cause chain |
 * | `Migrator <id>_<name>` | `effect/src/sql/Migrator.ts`, no attribute | `MigrationError` | the body's `SqlError` as its cause |
 *
 * The statement span's NAME is the database target (`db.namespace`, else the server address, else
 * `db.system.name`), so it is `postgres` on a default connection and something else elsewhere. A name set keyed
 * on `sql.execute` would match nothing. Statement spans are therefore matched by the attributes the SQL client
 * writes on them, `effect.sql.method` and `db.query.text`. Either alone identifies one; the pair is redundant so a
 * rename of one does not silently stop the match.
 *
 * Redaction strips only the exception message and stacktrace, so over-matching a stable library name costs
 * nothing an operator needs.
 */
export const LIBRARY_SPAN_NAMES: ReadonlySet<string> = new Set(["drizzle.operation", "sql.transaction"]);

/** The attributes `effect/sql` writes on every statement span, and on nothing else. */
export const STATEMENT_SPAN_ATTRIBUTES = ["effect.sql.method", "db.query.text"] as const;

/** The attribute `effect/sql`'s `Migrator` writes on `Migrator.run`. */
export const MIGRATOR_SPAN_ATTRIBUTES = ["effect.sql.migrator.table"] as const;

/** The upstream-authored name prefix of a migration's own span, `Migrator <id>_<name>`. */
export const SQL_SPAN_NAME_PREFIXES = ["Migrator "] as const;

/** Whether a span is one of the library SQL spans above. */
export const isLibrarySqlSpan = (span: {
  readonly name: string;
  /** Loosened from `ReadableSpan["attributes"]` so `ExportedSpan` can be handed to the same rule. */
  readonly attributes: Readonly<Record<string, unknown>>;
}): boolean =>
  LIBRARY_SPAN_NAMES.has(span.name) ||
  STATEMENT_SPAN_ATTRIBUTES.some((attribute) => attribute in span.attributes) ||
  MIGRATOR_SPAN_ATTRIBUTES.some((attribute) => attribute in span.attributes) ||
  SQL_SPAN_NAME_PREFIXES.some((prefix) => span.name.startsWith(prefix));

/**
 * ─── THE CLUSTER AND WORKFLOW FAMILY ────────────────────────────────────────
 *
 * `effect/workflow` and `effect/cluster` open spans around their own storage calls. Every `SqlMessageStorage`
 * method ends in `PersistenceError.refail`, which puts the raw `SqlError` under the error's only field, `cause`
 * (`effect/src/cluster/ClusterError.ts`), and the engine ends the path in `Effect.orDie`. The span end then
 * renders the cause chain, pg's own message, into `exception.stacktrace`.
 *
 * | Span (under `effect/src/`) | Carries |
 * |---|---|
 * | `<workflow>.execute`, `.poll`, `.interrupt`, `.resume` (`workflow/Workflow.ts`) | `executionId` |
 * | a step, named after the step (`workflow/internal/activity.ts`) | `executionId` |
 * | `WorkflowEngine.deferredResult` / `.deferredDone` / `.scheduleClock` (`workflow/WorkflowEngine.ts`) | `executionId`, `name` |
 * | every entity's RPC server span (`rpc/RpcServer.ts`, `cluster/internal/entityManager.ts`) | `rpc.system.name`, `rpc.method`, `entity.type`, `entity.id` |
 * | every entity's RPC client span (`rpc/RpcClient.ts`, `cluster/Sharding.ts`) | `rpc.system.name`, `rpc.method` |
 * | `Entity/keepAlive` (`cluster/Entity.ts`) | `enabled` only |
 * | `DurableQueue/<name>/process`, `/worker` (`workflow/DurableQueue.ts`) | `id`, or nothing |
 *
 * Matched by what the spans carry, not by a list of names: most are named after an arbitrary workflow, step or
 * entity, so a name list would miss the next one, and a name shape (`*.poll`) would catch an application span.
 * `executionId` is the workflow layer's own spelling; `entity.type` is on every entity span; `rpc.system.name` is
 * on every `effect/rpc` span. The keys are redundant on purpose. `Entity/keepAlive` and `DurableQueue/…` carry
 * none of them and have constant names, so they are matched by prefix.
 *
 * This covers upstream's own spans only. The defect continues into every span around the call; that half is the
 * durable package's call boundary, which seals it to a field-free tag.
 *
 * NOT COVERED: an upstream span that carries none of the keys and has no constant name (at 4.2.0,
 * `K8sHttpClient.createPod` and `RpcClient.batch`, neither used here); a `<workflow>.execute` that fails before
 * `executionId` is annotated (payload checks run first, so payloads carry ids only); `sql.connect`, which keeps
 * raw text off its exit by upstream design (`connect failed (<type>)`), and `BEGIN` / `COMMIT`, which match
 * neither family.
 */
export const CLUSTER_SPAN_ATTRIBUTES = ["executionId", "entity.type", "rpc.system.name"] as const;

/** The constant-named upstream spans that carry none of `CLUSTER_SPAN_ATTRIBUTES`. */
export const CLUSTER_SPAN_NAME_PREFIXES = ["Entity/", "DurableQueue/"] as const;

/** Whether a span is one of the cluster or workflow library spans above. */
export const isClusterLibrarySpan = (span: {
  readonly name: string;
  readonly attributes: Readonly<Record<string, unknown>>;
}): boolean =>
  CLUSTER_SPAN_ATTRIBUTES.some((attribute) => attribute in span.attributes) ||
  CLUSTER_SPAN_NAME_PREFIXES.some((prefix) => span.name.startsWith(prefix));

/**
 * ─── THE MODEL FAMILY ───────────────────────────────────────────────────────
 *
 * `effect/ai`'s `LanguageModel` opens a span around every model call and ends it with the provider's `AiError`
 * before any caller can map the error:
 *
 * | Span | Opened by (`effect/src/ai/LanguageModel.ts`) | Ends with a provider failure carrying |
 * |---|---|---|
 * | `LanguageModel.generateText` | `Effect.useSpan` | the error body's `message`, in the reason's `description` (`ai/amazon-bedrock/src/internal/errors.ts`) |
 * | `LanguageModel.generateObject` | `Effect.useSpan` | the same, on the object path |
 * | `LanguageModel.streamText` | `Effect.makeSpanScoped`, ended with the stream's exit | a stream exception's message, or part of a tool input that is not JSON |
 *
 * `effect/ai`'s `DecisionModel` (the scoring model) opens two more, with no attribute at all:
 *
 * | Span | Opened by (`effect/src/ai/DecisionModel.ts`) | Ends with a provider failure carrying |
 * |---|---|---|
 * | `DecisionModel.decide` | `Effect.withSpan` in `make` | the provider's `AiError`, its description verbatim; an input encode failure's message (`invalidUserInput`); or, from `requireAnswers`, a `ContentPolicyError` or an `InvalidOutputError` carrying the provider's own description of an unanswered decision |
 * | `DecisionModel.decideSettled` | `Effect.withSpan` in `make` | the first two; it reports unanswered decisions instead of failing |
 *
 * The span end renders it into `status.message` and the exception event's message and stacktrace.
 *
 * Matched by what upstream writes: `annotateRequestOptions` writes `gen_ai.output.type` and
 * `effect.ai.tool_choice` first thing on every request path, before the provider is called. And by the name
 * prefix, dot included, because `Prompt.make` runs inside the span before the annotation and can fail there; that
 * span carries neither attribute. The decision spans carry no attribute, so `DecisionModel.` is matched by its
 * prefix only.
 *
 * NOT COVERED: `Chat`'s spans (the kernel does not use `Chat`); tool arguments written as an attribute when
 * `Toolkit.RecordToolArguments` is on (the kernel passes no toolkit); the client HTTP span, which ends with the
 * status and URL only.
 */
export const MODEL_SPAN_ATTRIBUTES = ["gen_ai.output.type", "effect.ai.tool_choice"] as const;

/** The upstream-written name prefixes of the model spans and the decision spans, dot included. */
export const MODEL_SPAN_NAME_PREFIXES = ["LanguageModel.", "DecisionModel."] as const;

/** Whether a span is one of `effect/ai`'s model spans above. */
export const isModelLibrarySpan = (span: {
  readonly name: string;
  readonly attributes: Readonly<Record<string, unknown>>;
}): boolean =>
  MODEL_SPAN_ATTRIBUTES.some((attribute) => attribute in span.attributes) ||
  MODEL_SPAN_NAME_PREFIXES.some((prefix) => span.name.startsWith(prefix));

/** The whole rule `redactingSpanProcessor` applies: a library SQL span, a cluster or workflow span, or a model span. */
export const isRedactedLibrarySpan = (span: {
  readonly name: string;
  readonly attributes: Readonly<Record<string, unknown>>;
}): boolean => isLibrarySqlSpan(span) || isClusterLibrarySpan(span) || isModelLibrarySpan(span);

/**
 * What is stripped, and what survives.
 *
 * `exception.type` STAYS, bounded: the logger's policy (the type, never the message) applied to spans we do not own.
 * Effect's `causePrettyError` copies a defect's `name` into it, and a `name` can be caller data, so a value that
 * is not a bounded type name (`errorTag.ts`) is replaced by `"UnknownError"`, on the event and in the status.
 * The span itself survives with its name, timing, parent, status CODE and every ordinary attribute, including
 * `db.query.text`, which is parameterised SQL.
 *
 * `effect.cause` is Effect's `tracerLogger` writing a log's `Cause.pretty` onto the current span as an event
 * attribute. `ObservabilityLive` replaces the logger set, so `tracerLogger` is not installed; this key protects the
 * matched spans if it ever is.
 */
const REDACTED_KEYS = [ATTR_EXCEPTION_MESSAGE, ATTR_EXCEPTION_STACKTRACE, "effect.cause"] as const;

/**
 * The span end writes the failure to TWO places: `recordException` (the event) and
 * `setStatus({ code: ERROR, message: errors[0].message })`. Redacting only the event would leave
 * `status.message` carrying the text verbatim.
 */
const redactSpan = (span: ReadableSpan): ReadableSpan => {
  if (!isRedactedLibrarySpan(span)) return span;

  let tag: string | undefined;
  for (const event of span.events) {
    const attributes = event.attributes;
    if (attributes === undefined) continue;
    if (ATTR_EXCEPTION_TYPE in attributes) {
      const type = boundedTypeName(attributes[ATTR_EXCEPTION_TYPE]) ?? "UnknownError";
      attributes[ATTR_EXCEPTION_TYPE] = type;
      if (tag === undefined) tag = type;
    }
    for (const key of REDACTED_KEYS) {
      if (key in attributes) delete attributes[key];
    }
  }

  // `status` is readonly as a reference; `SpanStatus.message` is a mutable field. Replaced with the tag rather
  // than deleted, so an operator still sees which error ended the span.
  if (span.status.message !== undefined) span.status.message = tag ?? "";

  return span;
};

/**
 * Wraps a `SpanProcessor` and redacts the library spans (`isRedactedLibrarySpan`) on the way out.
 *
 * IN `onEnd`, MUTATING IN PLACE. `onEnd` is the last hook before the delegate queues the span, and the SDK hands
 * every processor the same object, so a copy would redact only our view and export the original. This is the
 * export pipeline, the one place mutating a `ReadableSpan` is the intended shape.
 *
 * `onEnding` is not forwarded: `@opentelemetry/sdk-trace` 3.1.1 declares it optional and experimental.
 */
export const redactingSpanProcessor = (delegate: SpanProcessor): SpanProcessor => ({
  onStart: (span: Span, parentContext: Context) => delegate.onStart(span, parentContext),
  onEnd: (span: ReadableSpan) => delegate.onEnd(redactSpan(span)),
  forceFlush: () => delegate.forceFlush(),
  shutdown: () => delegate.shutdown(),
});
