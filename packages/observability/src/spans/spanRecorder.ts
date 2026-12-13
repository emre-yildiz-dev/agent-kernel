import * as NodeSdk from "@effect/opentelemetry/NodeSdk";
import type { Resource } from "@effect/opentelemetry/Resource";
import {
  AlwaysOffSampler,
  createAlwaysRecordSampler,
  type ReadableSpan,
  type SpanProcessor,
} from "@opentelemetry/sdk-trace";
import type { Layer } from "effect";
import { makeSpanProcessor, makeTraceExporter } from "../exporters.js";
import { redactingSpanProcessor } from "./redactingSpanProcessor.js";

/**
 * Everything the OTLP exporter would ship for one span, as plain JSON values.
 *
 * No `@opentelemetry/*` type crosses this boundary, so a test in another package can assert on an exported span
 * without depending on the OpenTelemetry SDK itself.
 */
export interface ExportedSpan {
  readonly name: string;
  /** The span end writes the failure here as well as into the event; see `redactingSpanProcessor.ts`. */
  readonly statusMessage: string | undefined;
  /**
   * `SpanStatusCode`: 0 unset, 1 ok, 2 ERROR. A scrubbed span must keep 2: error-rate panels and alerts read this
   * field, and a scrubber that rebuilt the status would turn every failing library span green.
   */
  readonly statusCode: number;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly events: ReadonlyArray<{ readonly name: string; readonly attributes: Readonly<Record<string, unknown>> }>;
  readonly ended: boolean;
  readonly hasParent: boolean;
  /** Non-zero shows the span was not merely created, and that scrubbing did not flatten it. */
  readonly durationNanos: number;
}

const project = (span: ReadableSpan): ExportedSpan => ({
  name: span.name,
  statusMessage: span.status.message,
  statusCode: span.status.code,
  attributes: { ...span.attributes },
  events: span.events.map((event) => ({ name: event.name, attributes: { ...event.attributes } })),
  ended: span.ended,
  hasParent: span.parentSpanContext !== undefined,
  durationNanos: span.duration[0] * 1e9 + span.duration[1],
});

/**
 * A real tracer provider whose terminal processor snapshots each span instead of exporting it.
 *
 * `redact` is the only difference between the control and the fix, so a test can drive the same effect both
 * ways and compare.
 *
 * It snapshots in `onEnd` rather than reading an exporter afterwards: `layerTracerProvider` calls `forceFlush()`
 * then `shutdown()` when its scope closes, and `InMemorySpanExporter.shutdown()` empties its array, so a test
 * that read the exporter after the scope closed would see zero spans and every negative assertion would pass
 * vacuously.
 */
export const recordingTracing = (
  redact: boolean,
): { readonly layer: Layer.Layer<Resource>; readonly exported: () => ReadonlyArray<ExportedSpan> } => {
  const captured: Array<ExportedSpan> = [];
  const collector: SpanProcessor = {
    onStart: () => {},
    onEnd: (span: ReadableSpan) => {
      captured.push(project(span));
    },
    forceFlush: () => Promise.resolve(),
    shutdown: () => Promise.resolve(),
  };
  return {
    layer: NodeSdk.layer(() => ({
      resource: { serviceName: "spanRecorder" },
      spanProcessor: redact ? redactingSpanProcessor(collector) : collector,
    })),
    exported: () => captured,
  };
};

/**
 * The processor `ObservabilityLive` installs, `makeSpanProcessor` with the redaction inside it, with a recorder
 * after it.
 *
 * `recordingTracing(true)` wraps the recorder in `redactingSpanProcessor` directly, so it would keep passing with
 * the wrapper deleted from `makeSpanProcessor`; this one drives that very function. The SDK hands every processor
 * the same span object in order, and the redaction mutates it in place, so the recorder sees what the batch
 * processor queued.
 *
 * NOTHING IS EXPORTED. The provider records every span and samples none (`createAlwaysRecordSampler` over
 * `AlwaysOffSampler`): every processor's `onEnd` still runs, and the batch processor drops an unsampled span. The
 * exporter points at the discard port on loopback besides. `sampled()` counts any span that arrived sampled anyway,
 * which a test asserts is 0.
 *
 * IT SEES ROOT SPANS ONLY. `@effect/opentelemetry` makes every child of an unsampled span an unsampled no-op span
 * that never reaches a processor, so a nested span is absent here, not scrubbed. Use it for spans run at the root.
 */
export const recordingThroughMakeSpanProcessor = (): {
  readonly layer: Layer.Layer<Resource>;
  readonly exported: () => ReadonlyArray<ExportedSpan>;
  readonly sampled: () => number;
} => {
  const captured: Array<ExportedSpan> = [];
  let sampled = 0;
  const recorder: SpanProcessor = {
    onStart: () => {},
    onEnd: (span: ReadableSpan) => {
      if ((span.spanContext().traceFlags & 1) !== 0) sampled += 1;
      captured.push(project(span));
    },
    forceFlush: () => Promise.resolve(),
    shutdown: () => Promise.resolve(),
  };
  return {
    layer: NodeSdk.layer(() => ({
      resource: { serviceName: "spanRecorder" },
      spanProcessor: [makeSpanProcessor(makeTraceExporter("http://127.0.0.1:9")), recorder],
      tracerConfig: { sampler: createAlwaysRecordSampler(new AlwaysOffSampler()) },
    })),
    exported: () => captured,
    sampled: () => sampled,
  };
};

/** Everything one exported span would carry, as a single string, for a value sweep. */
export const everythingTheExporterShips = (span: ExportedSpan): string =>
  [span.name, span.statusMessage ?? "", JSON.stringify(span.attributes), JSON.stringify(span.events)].join("\n");

/**
 * Only the two places the span end writes a FAILURE: the status message and the exception events. Attributes
 * are excluded on purpose: an attribute is a decision made in the open at the instrumentation site (an id put on
 * a span deliberately), and sweeping them would fail a redaction test for a reason that is not a redaction
 * failure.
 */
export const whatAFailedSpanExitShips = (span: ExportedSpan): string =>
  [span.statusMessage ?? "", JSON.stringify(span.events)].join("\n");
