import { context as otelContext, trace as otelTrace, SeverityNumber } from "@opentelemetry/api";
import type { LoggerProvider } from "@opentelemetry/sdk-logs";
import { Logger, type LogLevel, References } from "effect";
import { ATTR_EXCEPTION_TYPE } from "./attrs.js";
import { errorTagOf, errorTagOfValue } from "./errorTag.js";

// Effect 4's LogLevel is a plain string union, so the switch matches on the level itself.
const severityOf = (level: LogLevel.LogLevel): SeverityNumber => {
  switch (level) {
    case "Debug":
    case "Trace":
    case "All":
      return SeverityNumber.DEBUG;
    case "Info":
      return SeverityNumber.INFO;
    case "Warn":
      return SeverityNumber.WARN;
    case "Error":
      return SeverityNumber.ERROR;
    case "Fatal":
      return SeverityNumber.FATAL;
    case "None":
      return SeverityNumber.UNSPECIFIED;
  }
};

/**
 * An Effect logger that forwards each log record to the OpenTelemetry `LoggerProvider`.
 *
 * Log annotations (`Effect.annotateLogs`) become log attributes. The active span's trace and span ids are read
 * from `@opentelemetry/api` and added as attributes when one is active there. Under `makeObservabilityLayer` none is:
 * log records do not carry the ids today, most likely because no OpenTelemetry context manager is registered.
 *
 * A FAILURE LEAVES AS A TAG (AD-18, INV-18). When the log carries a cause, the record gets `exception.type` from
 * `errorTagOf` and nothing else of it. `exception.message` and `exception.stacktrace` are deliberately absent: do
 * not add them. Rendering a cause invokes every error's `message` getter and walks its `cause` chain, which ships
 * driver text, SQL parameters and provider bodies.
 */
/**
 * An error or class instance (anything `errorTagOfValue` names, or an `Error`) becomes its tag, never its JSON:
 * its own fields can hold provider text, a cause or pg's detail. Plain objects and arrays keep JSON.
 */
const tagOrJson = (value: object): string =>
  errorTagOfValue(value) !== undefined || value instanceof Error
    ? (errorTagOfValue(value) ?? "UnknownError")
    : JSON.stringify(value);

export const makeOtelLogger = (loggerProvider: LoggerProvider) => {
  const otelLogger = loggerProvider.getLogger("@kernel/observability");

  return Logger.make((options) => {
    const attributes: Record<string, string | number | boolean> = {};
    // Effect 4 exposes log annotations as a plain record on a fiber reference.
    const annotations = options.fiber.getRef(References.CurrentLogAnnotations);
    for (const [k, v] of Object.entries(annotations)) {
      if (v === null || v === undefined) continue;
      if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
        attributes[k] = v;
      } else {
        attributes[k] = typeof v === "object" ? tagOrJson(v) : JSON.stringify(v);
      }
    }

    // Trace and span ids let the log line link back to its trace.
    const currentSpan = otelTrace.getSpan(otelContext.active());
    if (currentSpan) {
      const sc = currentSpan.spanContext();
      if (sc.traceId) attributes.trace_id = sc.traceId;
      if (sc.spanId) attributes.span_id = sc.spanId;
    }

    // Effect 4 always passes `message` as an array. Join the parts; JSON for non-primitives.
    const parts = Array.isArray(options.message) ? options.message : [options.message];
    const body = parts
      .map((p) => (typeof p === "string" ? p : typeof p === "object" && p !== null ? tagOrJson(p) : String(p)))
      .join(" ");

    // The cause's TYPE, and only its type.
    if (options.cause.reasons.length > 0) {
      attributes[ATTR_EXCEPTION_TYPE] = errorTagOf(options.cause);
    }

    otelLogger.emit({
      severityNumber: severityOf(options.logLevel),
      severityText: options.logLevel.toUpperCase(),
      body,
      attributes,
      timestamp: options.date,
    });
  });
};

/**
 * A layer that REPLACES the logger set with the OpenTelemetry logger. Replacing, not merging, removes Effect's
 * default console logger and `tracerLogger`, both of which render the cause (`test/loggerCauseRedaction.test.ts`).
 */
export const makeLoggerLayer = (loggerProvider: LoggerProvider) => Logger.layer([makeOtelLogger(loggerProvider)]);
