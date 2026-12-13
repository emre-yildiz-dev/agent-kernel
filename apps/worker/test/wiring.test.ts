/**
 * The worker's composition, built with no database (story 26): REQ-140, the scripted wiring exists in simulation
 * only; REQ-384, the worker's `Pack` is the receipt pack itself. The parts that reach outside the process are
 * replaced: a fixed Calendar in the mode under test, a `Db` that is never queried, the in-memory engine and in-memory sharding as the runner. The watchdog cron is
 * registered on that sharding; a tick that runs would find the `Db` unreachable and be sealed, never failing a test.
 */
import { describe, expect, it, vi } from "@effect/vitest";
import { ClusterConfig } from "@kernel/config/ClusterConfig";
import { DbConfig } from "@kernel/config/DbConfig";
import { OtelConfig } from "@kernel/config/OtelConfig";
import { Db } from "@kernel/db/Db";
import type { Mode } from "@kernel/domain/messages/out/exports/session";
import { WorkingDay } from "@kernel/domain/vocabulary";
import { ShardingTestLive, WorkflowTestLive } from "@kernel/durable/testing";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Gateway } from "@kernel/kernel/gateway/Gateway";
import type { ProviderLayer } from "@kernel/kernel/gateway/providers";
import { Pack } from "@kernel/kernel/pack";
import { receiptPack } from "@kernel/receipts/pack";
import { RightAnswers } from "@kernel/sim/scripted/rightAnswers";
import { layer as scriptedLayer } from "@kernel/test-utils/scriptedProvider";
import { Effect, Layer, Redacted } from "effect";
import { composeWorker, gatewayOptionsFor, type ScriptedWiring, scriptedWiring } from "../src/compose.js";

/** A scripted wiring that counts how often its services are built and its slot is called. */
const countingWiring = () => {
  const counts = { built: 0, slotCalls: 0 };
  const wiring: ScriptedWiring = {
    slot: (modelId) => {
      counts.slotCalls += 1;
      return scriptedLayer(modelId);
    },
    services: Layer.effect(
      RightAnswers,
      Effect.sync(() => {
        counts.built += 1;
        return RightAnswers.of({
          byImage: () => Effect.die("unused"),
          byKey: () => Effect.die("unused"),
          readers: {} as never,
          attempt: () => Effect.succeed(1),
        });
      }),
    ),
  };
  return { counts, wiring };
};

const configs = Layer.mergeAll(
  Layer.succeed(ClusterConfig, {
    pollIntervalMillis: 1000,
    retentionDays: 7,
    poolSize: 1,
    runnerHost: "127.0.0.1",
    runnerPort: 34431,
  }),
  Layer.succeed(DbConfig, { url: Redacted.make("postgres://unused"), poolSize: 1, statementTimeoutMillis: 1000 }),
  Layer.succeed(OtelConfig, {
    endpoint: "http://unused",
    serviceName: "worker-test",
    serviceVersion: "0.0.0",
    deploymentEnvironment: "test",
    metricExportIntervalMs: 5000,
    exportEnabled: false,
  }),
);

/**
 * A `Db` whose every member returns an effect that dies: a layer may prepare queries while it is built, and none
 * runs here, since the composition reads the mode from the fixed Calendar.
 */
const unreachableDb = new Proxy(
  {},
  { get: () => () => Effect.die(new Error("the wiring test has no database")) },
) as Db["Service"];

/** The worker's composition over the test's parts, with the database in `mode`. */
const workerIn = (mode: Mode, wiring: ScriptedWiring) =>
  composeWorker({
    config: configs,
    observability: Layer.empty,
    db: Layer.succeed(Db, unreachableDb),
    calendar: Calendar.fixed(WorkingDay.make(1), { mode, anchorDate: "2026-12-01" }),
    scripted: wiring,
    runner: Layer.merge(WorkflowTestLive, ShardingTestLive),
  });

describe("the worker's composition", () => {
  it("REQ-140: gives the gateway the scripted slot in simulation only", () => {
    const simulation = gatewayOptionsFor("simulation", scriptedWiring.slot);
    expect(simulation).toEqual({ mode: "simulation", scripted: scriptedWiring.slot });
    const live = gatewayOptionsFor("live", scriptedWiring.slot);
    expect(live).toEqual({ mode: "live" });
    expect("scripted" in live).toBe(false);
  });

  it.effect("REQ-140: builds the scripted wiring once in simulation", () => {
    const { counts, wiring } = countingWiring();
    return Effect.gen(function* () {
      const gateway = yield* Gateway;
      expect(gateway).toBeDefined();
      expect(counts.built).toBe(1);
    }).pipe(Effect.provide(workerIn("simulation", wiring)));
  });

  it.effect("REQ-140: never builds the scripted wiring in live mode", () => {
    const { counts, wiring } = countingWiring();
    return Effect.gen(function* () {
      const gateway = yield* Gateway;
      expect(gateway).toBeDefined();
      expect(counts.built).toBe(0);
      expect(counts.slotCalls).toBe(0);
    }).pipe(Effect.provide(workerIn("live", wiring)));
  });

  it.effect("REQ-140: hands Gateway.layer the wiring's slot in simulation and no slot in live mode", () => {
    const { wiring } = countingWiring();
    const spy = vi.spyOn(Gateway, "layer");
    const optionsIn = (mode: Mode) =>
      Effect.gen(function* () {
        spy.mockClear();
        yield* Effect.provide(
          Effect.gen(function* () {
            yield* Gateway;
          }),
          workerIn(mode, wiring),
        );
        expect(spy).toHaveBeenCalledTimes(1);
        return spy.mock.calls[0]?.[0];
      });
    return Effect.gen(function* () {
      const simulation = yield* optionsIn("simulation");
      expect(simulation?.mode).toBe("simulation");
      expect(simulation?.scripted).toBe(wiring.slot);
      const live = yield* optionsIn("live");
      expect(live?.mode).toBe("live");
      expect(live !== undefined && "scripted" in live).toBe(false);
    }).pipe(Effect.ensuring(Effect.sync(() => spy.mockRestore())));
  });

  it.effect("REQ-384: the worker's Pack is the receipt pack itself", () =>
    Effect.gen(function* () {
      const pack = yield* Pack;
      expect(pack).toBe(receiptPack);
    }).pipe(Effect.provide(workerIn("simulation", countingWiring().wiring))),
  );
});

/** A provider slot keeps the scripted provider's shape: a model id and the call's limits. */
export const _slotShape: ProviderLayer<RightAnswers> = scriptedWiring.slot;
