/**
 * `ObservabilityLive` WITH THE TELEMETRY EXPORT SWITCHED OFF (REQ-419, `TELEMETRY_EXPORT=false`, the box).
 *
 * The layer builds from `OtelConfig` alone, with no collector anywhere, and builds no OTLP exporter. A log goes to the
 * console through the kernel's own logger: a cause leaves as its tag only (INV-18), so a marker held in the cause's
 * message never reaches the console. Control: the same body under Effect's default logger (no observability layer)
 * prints the marker, so the capture below would see a leak.
 */

import { inspect } from "node:util";
import { describe, expect, it, vi } from "@effect/vitest";
import { OtelConfig } from "@kernel/config/OtelConfig";
import { ObservabilityLive } from "@kernel/observability/ObservabilityLive";
import { Cause, Data, Effect, Layer } from "effect";

const MARKER = "MARKER-telemetry-off-5d1c";

class MarkerFailure extends Data.TaggedError("MarkerFailure")<{ readonly detail: string }> {
  override get message() {
    return `driver said: ${this.detail}`;
  }
}

const telemetryOff = ObservabilityLive.pipe(
  Layer.provide(
    Layer.succeed(OtelConfig, {
      // Never dialled: with the switch off no exporter is built.
      endpoint: "http://127.0.0.1:9",
      serviceName: "telemetry-off-test",
      serviceVersion: "0.0.0",
      deploymentEnvironment: "test",
      metricExportIntervalMs: 60_000,
      exportEnabled: false,
    }),
  ),
);

/** The body: one error log whose cause's message holds the marker. */
const body = Effect.logError("probe line", Cause.fail(new MarkerFailure({ detail: MARKER })));

/** Runs `effect` with every console channel a logger could write to captured; returns what was written. */
const captured = <E>(effect: Effect.Effect<void, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const written: Array<string> = [];
      const record = (...args: ReadonlyArray<unknown>) => {
        written.push(args.map((arg) => (typeof arg === "string" ? arg : inspect(arg, { depth: 10 }))).join(" "));
      };
      const spies = (["log", "error", "info", "warn", "dir"] as const).map((method) =>
        vi.spyOn(console, method).mockImplementation(record),
      );
      return { written, spies };
    }),
    ({ written }) => Effect.as(effect, written),
    ({ spies }) =>
      Effect.sync(() => {
        for (const spy of spies) spy.mockRestore();
      }),
  );

describe("ObservabilityLive with TELEMETRY_EXPORT=false", () => {
  it.live("builds with no collector and prints the log with the cause's tag, never its message", () =>
    Effect.gen(function* () {
      const written = yield* captured(body.pipe(Effect.provide(telemetryOff)));
      // The record exists before asserting what it lacks.
      const record = written.find((line) => line.includes("probe line"));
      expect(record).toBeDefined();
      expect(record).toContain("MarkerFailure");
      expect(written.join("\n")).not.toContain(MARKER);
    }),
  );

  it.live("control: the same body under Effect's default logger prints the marker", () =>
    Effect.gen(function* () {
      const written = yield* captured(body);
      expect(written.join("\n")).toContain(MARKER);
    }),
  );
});
