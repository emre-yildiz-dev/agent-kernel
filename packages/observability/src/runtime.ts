import { metrics } from "@opentelemetry/api";
import { HostMetrics } from "@opentelemetry/host-metrics";
import { Effect, Layer } from "effect";

/**
 * Starts `@opentelemetry/host-metrics`: process CPU and memory, event loop lag and heap (best effort under Bun).
 *
 * It reads the global `MeterProvider` from `@opentelemetry/api`. Nothing in `@effect/opentelemetry` (and so nothing
 * in `ObservabilityLive`) sets a global `MeterProvider`, so today it records into the no-op provider and exports
 * nothing until one is set. `HostMetrics` has no shutdown; its timers end with the process.
 */
export const RuntimeMetricsLive = Layer.effectDiscard(
  Effect.sync(() => {
    const host = new HostMetrics({
      meterProvider: metrics.getMeterProvider(),
      name: "@kernel/observability/runtime",
    });
    host.start();
  }),
);
