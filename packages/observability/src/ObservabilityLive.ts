// Import `NodeSdk` by subpath, never the `@effect/opentelemetry` barrel: the barrel re-exports `WebSdk`, whose
// browser SDK is an optional peer that is not installed, so a barrel import crashes at startup.
import * as NodeSdk from "@effect/opentelemetry/NodeSdk";
import { OtelConfig } from "@kernel/config/OtelConfig";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  BatchLogRecordProcessor,
  ConsoleLogRecordExporter,
  LoggerProvider,
  type LogRecordExporter,
  SimpleLogRecordProcessor,
} from "@opentelemetry/sdk-logs";
import { PeriodicExportingMetricReader, type PushMetricExporter } from "@opentelemetry/sdk-metrics";
import type { SpanExporter } from "@opentelemetry/sdk-trace";
import { Effect, Layer } from "effect";
import { makeLogExporter, makeMetricExporter, makeSpanProcessor, makeTraceExporter } from "./exporters.js";
import { makeLoggerLayer } from "./logger.js";
import { type BuiltResource, buildResource } from "./resource.js";

/** Where the three signals go: OTLP in a process, in-memory exporters in a test. */
export interface TelemetrySinks {
  readonly spans: SpanExporter;
  readonly metrics: PushMetricExporter;
  readonly logs: LogRecordExporter;
}

/**
 * The composed OpenTelemetry layer, over any three exporters. `ObservabilityLive` calls it with the OTLP
 * exporters; `test/observabilityLive.test.ts` calls it with in-memory ones.
 *
 * Provides:
 *   - a tracer: `Effect.withSpan` spans go through `makeSpanProcessor`, the redaction inside it;
 *   - a meter: Effect metrics become OpenTelemetry metrics of the same name, read every
 *     `metricExportIntervalMs` and once more on shutdown;
 *   - a logger: `Effect.log*` goes through the kernel's own logger, which REPLACES the logger set.
 *
 * The logger is the kernel's over a hand-built `LoggerProvider`, not `NodeSdk`'s `logRecordProcessor`: that one
 * installs upstream's logger merged with the existing set, which keeps the console logger and `tracerLogger`, both
 * of which render the cause.
 *
 * When the scope closes, the tracer and meter providers flush and shut down, and a finalizer shuts the
 * `LoggerProvider` down, which flushes its batch first.
 */
export const makeObservabilityLayer = (
  resource: BuiltResource,
  sinks: TelemetrySinks,
  metricExportIntervalMs: number,
): Layer.Layer<never> =>
  // Built inside the layer, so each build gets its own `LoggerProvider`: a layer value built twice must not log
  // into a provider the first scope already shut down.
  Layer.unwrap(
    Effect.sync(() => {
      const loggerProvider = new LoggerProvider({
        resource: resourceFromAttributes(resource.attributes),
        processors: [new BatchLogRecordProcessor({ exporter: sinks.logs })],
      });

      const sdkLayer = NodeSdk.layer(() => ({
        resource: {
          serviceName: resource.serviceName,
          attributes: resource.attributes,
        },
        // `makeSpanProcessor`, never a bare `BatchSpanProcessor`: library spans end with raw driver and provider
        // text, and only the processor can reach them (`spans/redactingSpanProcessor.ts`).
        spanProcessor: makeSpanProcessor(sinks.spans),
        metricReader: new PeriodicExportingMetricReader({
          exporter: sinks.metrics,
          exportIntervalMillis: metricExportIntervalMs,
        }),
      }));

      const loggerLayer = makeLoggerLayer(loggerProvider);

      const shutdownLayer = Layer.effectDiscard(
        Effect.addFinalizer(() => Effect.promise(() => loggerProvider.shutdown())),
      );

      return Layer.mergeAll(sdkLayer, loggerLayer, shutdownLayer);
    }),
  );

/**
 * The layer of a process whose telemetry export is off (`TELEMETRY_EXPORT=false`, the box; REQ-419): no tracer, no
 * meter, no OTLP exporter. Logs go through the kernel's own logger (`makeLoggerLayer`, so a cause leaves as its tag
 * only) to a `LoggerProvider` that prints each record to the console as it is emitted, for the journal.
 */
export const makeConsoleObservabilityLayer = (resource: BuiltResource): Layer.Layer<never> =>
  // Built inside the layer, so each build gets its own `LoggerProvider` (as `makeObservabilityLayer`).
  Layer.unwrap(
    Effect.sync(() => {
      const loggerProvider = new LoggerProvider({
        resource: resourceFromAttributes(resource.attributes),
        processors: [new SimpleLogRecordProcessor({ exporter: new ConsoleLogRecordExporter() })],
      });
      const shutdownLayer = Layer.effectDiscard(
        Effect.addFinalizer(() => Effect.promise(() => loggerProvider.shutdown())),
      );
      return Layer.mergeAll(makeLoggerLayer(loggerProvider), shutdownLayer);
    }),
  );

/**
 * The OpenTelemetry layer of a process: `makeObservabilityLayer` over the OTLP exporters at `OtelConfig.endpoint`, or
 * `makeConsoleObservabilityLayer` when `OtelConfig.exportEnabled` is false, decided before any exporter is built.
 * Provided once at the entry point of each process (server, worker).
 */
export const ObservabilityLive = Layer.unwrap(
  Effect.gen(function* () {
    const cfg = yield* OtelConfig;
    if (!cfg.exportEnabled) return makeConsoleObservabilityLayer(buildResource(cfg));
    return makeObservabilityLayer(
      buildResource(cfg),
      {
        spans: makeTraceExporter(cfg.endpoint),
        metrics: makeMetricExporter(cfg.endpoint),
        logs: makeLogExporter(cfg.endpoint),
      },
      cfg.metricExportIntervalMs,
    );
  }),
);
