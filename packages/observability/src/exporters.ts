import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-http";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { BatchSpanProcessor, type SpanExporter, type SpanProcessor } from "@opentelemetry/sdk-trace";
import { redactingSpanProcessor } from "./spans/redactingSpanProcessor.js";

/**
 * OTLP over HTTP exporter factories. The three signals share one endpoint, with the paths `/v1/traces`,
 * `/v1/logs` and `/v1/metrics` the OTLP HTTP spec requires. A 10 s timeout notices a dead collector promptly.
 */
export const makeTraceExporter = (endpoint: string): OTLPTraceExporter =>
  new OTLPTraceExporter({
    url: `${endpoint}/v1/traces`,
    timeoutMillis: 10_000,
  });

export const makeLogExporter = (endpoint: string): OTLPLogExporter =>
  new OTLPLogExporter({
    url: `${endpoint}/v1/logs`,
    timeoutMillis: 10_000,
  });

export const makeMetricExporter = (endpoint: string): OTLPMetricExporter =>
  new OTLPMetricExporter({
    url: `${endpoint}/v1/metrics`,
    timeoutMillis: 10_000,
  });

/**
 * The only span processor the kernel ships, with the redaction INSIDE it.
 *
 * A bare `BatchSpanProcessor` exports the library spans verbatim (see `spans/redactingSpanProcessor.ts`).
 * Composed here so that the processor `ObservabilityLive` installs is one function with one test:
 * `test/redactingSpanProcessor.test.ts` drives this function, so deleting the wrapper fails a unit test.
 */
export const makeSpanProcessor = (exporter: SpanExporter): SpanProcessor =>
  redactingSpanProcessor(
    new BatchSpanProcessor({
      exporter,
      maxQueueSize: 2048,
      scheduledDelayMillis: 1_000,
      maxExportBatchSize: 512,
    }),
  );
