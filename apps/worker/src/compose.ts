/**
 * The worker's composition (story 26, REQ-139, REQ-140, REQ-384, AD-4, AD-10, AD-23): every kernel service the
 * handlers need, the only runner, and the handlers registered on it, in one layer that requires nothing.
 *
 * Built from the bottom up: configuration, then observability, then `Db`, then `Pack` (the receipt pack), the
 * Calendar and the price lists, then Settings and Record, then the gateway, then the ladder, memory and the Outbox
 * (story 69: `question@1` fetches its rows through it), then the
 * runner, then the handlers. `Db` sits below the gateway (`Layer.provideMerge`), so a gateway that reads the record
 * itself finds the same pool.
 *
 * The gateway is built from the database's mode (`Calendar.databaseMode`): in simulation it gets the scripted
 * provider's slot and the scripted wiring is built; in live mode the wiring is never built and the gateway has no
 * scripted slot, so a scripted reference is refused `ScriptedInLive` (AD-10 rule 4). A database with no applied mode
 * (not bootstrapped) makes `databaseMode` die `SettingsUnavailable`, so the worker refuses to boot.
 *
 * The runner identity is `ClusterConfig`'s stable defaults (or its environment): nothing here derives it from the
 * process id or the host. No model id appears here (INV-10): references come from settings and bundle versions.
 */
import { ClusterConfig } from "@kernel/config/ClusterConfig";
import { DbConfig } from "@kernel/config/DbConfig";
import { OtelConfig } from "@kernel/config/OtelConfig";
import { Db } from "@kernel/db/Db";
import { DbLive } from "@kernel/db/DbLive";
import type { Mode } from "@kernel/domain/messages/out/exports/session";
import { WorkflowRunnerLive } from "@kernel/durable/Runner";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Gateway, type GatewayOptions } from "@kernel/kernel/gateway/Gateway";
import type { ProviderLayer } from "@kernel/kernel/gateway/providers";
import { Ladder } from "@kernel/kernel/ladder/Ladder";
import { Memory } from "@kernel/kernel/memory/Memory";
import { Reviews } from "@kernel/kernel/memory/Reviews";
import { Outbox } from "@kernel/kernel/outbox/Outbox";
import { packLayer } from "@kernel/kernel/pack";
import { Record } from "@kernel/kernel/record/Record";
import { PriceListsLive } from "@kernel/kernel/settings/priceLists";
import { Settings } from "@kernel/kernel/settings/Settings";
import { ObservabilityLive } from "@kernel/observability/ObservabilityLive";
import { receiptPack } from "@kernel/receipts/pack";
import { rightAnswersFromDatabase } from "@kernel/sim/scripted/database";
import { layer as scriptedProvider } from "@kernel/sim/scripted/provider";
import type { RightAnswers } from "@kernel/sim/scripted/rightAnswers";
import { type Config, Effect, Layer } from "effect";
import type { Sharding } from "effect/cluster";
import type { SqlError } from "effect/sql/SqlError";
import type { WorkflowEngine } from "effect/workflow";
import { HandlersLive } from "./handlers.js";

/**
 * The scripted provider as the worker wires it in simulation (AD-10): the gateway's slot, and the services the slot
 * requires (the right answers in the `sim` schema).
 */
export interface ScriptedWiring {
  readonly slot: ProviderLayer<RightAnswers>;
  readonly services: Layer.Layer<RightAnswers, never, Db>;
}

/** The worker's scripted wiring: the scripted provider over the simulation database's right answers. */
export const scriptedWiring: ScriptedWiring = { slot: scriptedProvider, services: rightAnswersFromDatabase };

/** The gateway's options for a database mode: the scripted slot in simulation only (REQ-140). */
export function gatewayOptionsFor<R>(mode: "simulation", scripted: ProviderLayer<R>): GatewayOptions<R>;
export function gatewayOptionsFor<R>(mode: "live", scripted: ProviderLayer<R>): GatewayOptions<never>;
export function gatewayOptionsFor<R>(mode: Mode, scripted: ProviderLayer<R>): GatewayOptions<R> | GatewayOptions<never>;
export function gatewayOptionsFor<R>(
  mode: Mode,
  scripted: ProviderLayer<R>,
): GatewayOptions<R> | GatewayOptions<never> {
  return mode === "simulation" ? { mode, scripted } : { mode };
}

/** What `Gateway.layer` requires besides a scripted slot's services, whatever its story adds to it. */
type GatewayNeeds = Layer.Services<ReturnType<typeof Gateway.layer<never>>>;

/**
 * The gateway over the database's mode. The scripted wiring's services are built in the simulation branch only, so a
 * live database never builds them (REQ-140).
 */
export const GatewayLive = (wiring: ScriptedWiring): Layer.Layer<Gateway, never, GatewayNeeds | Calendar | Db> =>
  Layer.unwrap(
    Effect.gen(function* () {
      const calendar = yield* Calendar;
      const { mode } = yield* calendar.databaseMode;
      return mode === "simulation"
        ? Gateway.layer(gatewayOptionsFor(mode, wiring.slot)).pipe(Layer.provide(wiring.services))
        : Gateway.layer(gatewayOptionsFor(mode, wiring.slot));
    }),
  );

/** The parts of the composition that reach outside the process; `WorkerLive` passes the live ones. */
export interface WorkerParts {
  readonly config: Layer.Layer<ClusterConfig | DbConfig | OtelConfig, Config.ConfigError>;
  readonly observability: Layer.Layer<never, never, OtelConfig>;
  readonly db: Layer.Layer<Db, SqlError, DbConfig>;
  readonly calendar: Layer.Layer<Calendar, never, Db>;
  readonly scripted: ScriptedWiring;
  readonly runner: Layer.Layer<WorkflowEngine.WorkflowEngine | Sharding.Sharding, SqlError, ClusterConfig | DbConfig>;
}

/**
 * The worker: every handler on the runner, over the kernel's services. Requires nothing. Its output keeps the
 * services (`Pack` among them), so a test can read what the composition provides.
 */
export const composeWorker = (parts: WorkerParts) => {
  const base = Layer.mergeAll(packLayer(receiptPack), parts.calendar, PriceListsLive).pipe(
    Layer.provideMerge(parts.db),
  );
  const services = Layer.mergeAll(Settings.layer, Record.layer).pipe(Layer.provideMerge(base));
  const gateway = GatewayLive(parts.scripted).pipe(Layer.provideMerge(services));
  const kernel = Layer.mergeAll(Ladder.layer, Memory.layer, Reviews.layer, Outbox.layer).pipe(
    Layer.provideMerge(gateway),
  );
  return HandlersLive.pipe(
    Layer.provideMerge(Layer.merge(parts.runner, kernel)),
    Layer.provideMerge(parts.observability),
    Layer.provide(parts.config),
  );
};

/** The live worker: configuration from the environment, OTLP, the database, the live Calendar, the cluster runner. */
export const WorkerLive = composeWorker({
  config: Layer.mergeAll(ClusterConfig.layer, DbConfig.layer, OtelConfig.layer),
  observability: ObservabilityLive,
  db: Db.layer.pipe(Layer.provideMerge(DbLive)),
  calendar: Calendar.layer,
  scripted: scriptedWiring,
  runner: WorkflowRunnerLive,
});
