import { Effect, Metric } from "effect";

/**
 * Reads `kernel_sealed_failures_total` from the current `Metric.MetricRegistry`: the count for `{site, reason}`, and
 * every label value of the counter, for a sweep. Provide a fresh registry (`new Map()`) around the test, so counts
 * from other tests do not leak in.
 */
export const sealedFailures = Effect.map(Metric.snapshot, (snapshots) => {
  const series = snapshots.filter((snapshot) => snapshot.id === "kernel_sealed_failures_total");
  return {
    count: (site: string, reason: string): number =>
      series
        .filter((s) => s.attributes?.site === site && s.attributes?.reason === reason)
        .reduce((total, s) => total + (s.type === "Counter" ? Number(s.state.count) : 0), 0),
    labels: JSON.stringify(series.map((s) => s.attributes)),
  };
});
