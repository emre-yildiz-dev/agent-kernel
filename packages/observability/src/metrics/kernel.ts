import { Metric } from "effect";

/**
 * The kernel's counters (REQ-046). They mirror the record for dashboards and are never its source: energy and
 * cost are computed from the record (AD-7, AD-9).
 *
 * Each becomes an OpenTelemetry metric of the same name. Labels are left to the stories that increment them.
 * There is no failure counter here: a failure tag is a label on the counter of the story that owns it.
 */
export const callsTotal = Metric.counter("kernel_calls_total", {
  description: "Model calls the kernel recorded",
  incremental: true,
});

export const tokensTotal = Metric.counter("kernel_tokens_total", {
  description: "Tokens of the recorded model calls",
  incremental: true,
});

export const costMicroUsdTotal = Metric.counter("kernel_cost_micro_usd_total", {
  description: "Metered cost of the recorded model calls, integer micro-USD",
  incremental: true,
});

export const passUpsTotal = Metric.counter("kernel_pass_ups_total", {
  description: "Pass-ups",
  incremental: true,
});

export const handOffsTotal = Metric.counter("kernel_hand_offs_total", {
  description: "Hand-offs",
  incremental: true,
});

export const budgetStopsTotal = Metric.counter("kernel_budget_stops_total", {
  description: "Runs stopped on budget",
  incremental: true,
});

export const refusedUploadsTotal = Metric.counter("kernel_refused_uploads_total", {
  description: "Receipt images refused at upload",
  incremental: true,
});

/** The seven counters, in one list. */
export const kernelCounters: ReadonlyArray<Metric.Counter<number>> = [
  callsTotal,
  tokensTotal,
  costMicroUsdTotal,
  passUpsTotal,
  handOffsTotal,
  budgetStopsTotal,
  refusedUploadsTotal,
];
