/**
 * THE LAYER `ObservabilityLive` BUILDS, AGAINST IN-MEMORY EXPORTERS (REQ-043, REQ-046).
 *
 * `ObservabilityLive` is `makeObservabilityLayer` over the OTLP exporters; this file calls the same function with
 * in-memory exporters, so the tracer, the meter and the logger under test are the ones a process installs.
 *
 * READ AFTER THE SCOPE CLOSES. When the layer's scope closes, each provider flushes and then shuts its exporter
 * down, and the periodic metric reader exports once more on shutdown. The in-memory span and log exporters empty
 * their records on `shutdown()`, so the subclasses below keep them; the records are read once the run has
 * returned, which is when the flush has happened. The metric interval is long, so the shutdown export is the one
 * that carries the counters.
 */

import { describe, expect, it } from "@effect/vitest";
import { kernelCounters } from "@kernel/observability/metrics/kernel";
import { makeObservabilityLayer } from "@kernel/observability/ObservabilityLive";
import type { BuiltResource } from "@kernel/observability/resource";
import { InMemoryLogRecordExporter } from "@opentelemetry/sdk-logs";
import { AggregationTemporality, InMemoryMetricExporter, type ResourceMetrics } from "@opentelemetry/sdk-metrics";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { Cause, Effect, Metric } from "effect";

/** Keeps its spans through `shutdown()`, which upstream's exporter empties. */
class KeepingSpanExporter extends InMemorySpanExporter {
  override shutdown(): Promise<void> {
    return Promise.resolve();
  }
}

/** Keeps its log records through `shutdown()`, which upstream's exporter empties. */
class KeepingLogRecordExporter extends InMemoryLogRecordExporter {
  override async shutdown(): Promise<void> {}
}

const SERVICE_NAME = "observability-live-test";

const resource: BuiltResource = {
  serviceName: SERVICE_NAME,
  attributes: { "service.name": SERVICE_NAME, "deployment.environment": "test" },
};

/** Runs `program` under the real layer and returns what reached each exporter after the scope closed. */
const runThroughTheLayer = async (program: Effect.Effect<void>) => {
  const spans = new KeepingSpanExporter();
  const metrics = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const logs = new KeepingLogRecordExporter();
  await Effect.runPromise(
    program.pipe(
      Effect.provide(makeObservabilityLayer(resource, { spans, metrics, logs }, 60_000)),
      // A fresh metric registry per run, so one test's counters do not reach the other's export.
      Effect.provideService(Metric.MetricRegistry, new Map()),
    ),
  );
  return { spans: spans.getFinishedSpans(), metrics: metrics.getMetrics(), logs: logs.getFinishedLogRecords() };
};

/** Every metric in the last export, by name, with the sum of its data point values. */
const lastExport = (exports: ReadonlyArray<ResourceMetrics>): Map<string, number> => {
  const last = exports.at(-1);
  const byName = new Map<string, number>();
  for (const scope of last?.scopeMetrics ?? []) {
    for (const metric of scope.metrics) {
      const total = metric.dataPoints.reduce(
        (sum, point) => sum + (typeof point.value === "number" ? point.value : 0),
        0,
      );
      byName.set(metric.descriptor.name, total);
    }
  }
  return byName;
};

describe("makeObservabilityLayer, the layer ObservabilityLive builds", () => {
  it("REQ-043: one span, one counter update and one log reach their exporters", async () => {
    const counter = Metric.counter("observability_live_test_total", { incremental: true });
    const exported = await runThroughTheLayer(
      Effect.gen(function* () {
        yield* Metric.update(counter, 1);
        yield* Effect.logInfo("one log line").pipe(Effect.annotateLogs({ job: "job-1" }));
      }).pipe(Effect.withSpan("ObservabilityLive.probe")),
    );

    expect(exported.spans.map((span) => span.name)).toEqual(["ObservabilityLive.probe"]);
    const [span] = exported.spans;
    expect(span?.resource.attributes["service.name"]).toBe(SERVICE_NAME);

    expect(exported.metrics.length, "the shutdown export happened").toBeGreaterThan(0);
    // Exactly the one metric: the layer adds none of its own, and the kernel counters are not touched here.
    expect([...lastExport(exported.metrics)]).toEqual([["observability_live_test_total", 1]]);

    expect(exported.logs.map((record) => record.body)).toEqual(["one log line"]);
    const [record] = exported.logs;
    expect(record?.attributes.job).toBe("job-1");
    expect(record?.severityText).toBe("INFO");
    expect(record?.resource.attributes["service.name"]).toBe(SERVICE_NAME);
  });

  it("the layer installs the redaction: a library span and a logged cause leave without the secret", async () => {
    const PLANTED = "PLANTED-SECRET-layer-91d2";
    const failure = () => new Error(`Failed query: insert … params: ${PLANTED}`);
    const exported = await runThroughTheLayer(
      Effect.gen(function* () {
        yield* Effect.exit(Effect.die(failure()).pipe(Effect.withSpan("drizzle.operation")));
        yield* Effect.logError("msg", Cause.die(failure()));
      }),
    );

    const [span] = exported.spans;
    expect(exported.spans.map((s) => s.name)).toEqual(["drizzle.operation"]);
    expect(span?.status.code).toBe(2);
    expect(span?.events.find((event) => event.name === "exception")?.attributes?.["exception.type"]).toBe("Error");
    expect(JSON.stringify([span?.status, span?.events])).not.toContain(PLANTED);

    expect(exported.logs).toHaveLength(1);
    const [record] = exported.logs;
    expect(record?.body).toBe("msg");
    expect(record?.attributes["exception.type"]).toBe("Error");
    expect(JSON.stringify([record?.body, record?.attributes])).not.toContain(PLANTED);
  });

  it("REQ-046: each of the seven kernel counters reaches the metric exporter under its name", async () => {
    expect(kernelCounters.map((counter) => counter.id)).toEqual([
      "kernel_calls_total",
      "kernel_tokens_total",
      "kernel_cost_micro_usd_total",
      "kernel_pass_ups_total",
      "kernel_hand_offs_total",
      "kernel_budget_stops_total",
      "kernel_refused_uploads_total",
    ]);
    const exported = await runThroughTheLayer(
      Effect.forEach(kernelCounters, (counter) => Metric.update(counter, 1), { discard: true }),
    );
    const byName = lastExport(exported.metrics);
    expect([...byName.keys()].sort()).toEqual(kernelCounters.map((counter) => counter.id).sort());
    for (const counter of kernelCounters) {
      expect(byName.get(counter.id), counter.id).toBe(1);
    }
  });
});
