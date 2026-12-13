/**
 * The server's composition (story 24, REQ-384, REQ-451, REQ-457, AD-3, AD-4, AD-17, AD-23): the concrete API
 * (`ReceiptApi`) served over HTTP, behind `Session`, over the kernel's services, in one layer that requires nothing.
 *
 * Built from the bottom up: configuration, then observability, then `Db`, then `Pack` (the receipt pack, the same
 * value the worker provides) and the Calendar, then Record and Settings, then the Outbox, auth, the storage-only
 * workflow client and the update hub (story 25: the process's one `LISTEN` on Record's channel), then the Inbox over
 * the walk's definition, then the `Session` middleware and the routes. The server registers no workflow body:
 * `WorkflowClientLive` only writes to and reads from the engine's tables, and the Inbox starts the walk with
 * `{ discard: true }` (AD-4).
 *
 * The listener is built last and only after `Calendar.databaseMode` has answered: a database with no applied mode
 * (not bootstrapped) makes it die `SettingsUnavailable`, so the server refuses to boot and never listens. The mode
 * and the anchor date come from the database, never from `MODE`. The listener binds `HOST` (default 127.0.0.1) on
 * `PORT` (default 3000).
 */
import { BunHttpServer } from "@effect/platform-bun";
import { AuthLive } from "@kernel/auth/AuthLive";
import type { AuthService } from "@kernel/auth/AuthService";
import { AuthConfig } from "@kernel/config/AuthConfig";
import { ClusterConfig } from "@kernel/config/ClusterConfig";
import { DbConfig } from "@kernel/config/DbConfig";
import { InviteConfig } from "@kernel/config/InviteConfig";
import { OtelConfig } from "@kernel/config/OtelConfig";
import { ServerConfig, type ServerConfigShape } from "@kernel/config/ServerConfig";
import { Db } from "@kernel/db/Db";
import { DbLive } from "@kernel/db/DbLive";
import { WorkflowClientLive } from "@kernel/durable/Client";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Inbox } from "@kernel/kernel/inbox/Inbox";
import { Ladder } from "@kernel/kernel/ladder/Ladder";
import { Memory } from "@kernel/kernel/memory/Memory";
import { Reviews } from "@kernel/kernel/memory/Reviews";
import { Outbox } from "@kernel/kernel/outbox/Outbox";
import { packLayer } from "@kernel/kernel/pack";
import { RECORD_CHANNEL, Record } from "@kernel/kernel/record/Record";
import { Settings } from "@kernel/kernel/settings/Settings";
import { walkOf } from "@kernel/kernel/workflows/walk";
import { ObservabilityLive } from "@kernel/observability/ObservabilityLive";
import { ReceiptApi } from "@kernel/receipts/api";
import { receiptPack } from "@kernel/receipts/pack";
import { type Config, Effect, Layer } from "effect";
import { HttpRouter } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import type { SqlError } from "effect/sql/SqlError";
import type { WorkflowEngine } from "effect/workflow";
import { AuthGroupLive } from "./auth.js";
import { DecisionGroupLive } from "./groups/decision.js";
import { HandOffGroupLive } from "./groups/handOff.js";
import { InboxGroupLive } from "./groups/inbox.js";
import { RecordExportGroupLive } from "./groups/recordExport.js";
import { SessionLive } from "./session.js";
import { UpdateHub } from "./updates.js";

/** The walk the Inbox starts for a `Job`: its definition only, never run here (AD-4). */
const walk = walkOf(receiptPack).workflow;

/** The live listener: Bun on `HOST`:`PORT`, with Bun's platform services. */
export const bunListener = (config: ServerConfigShape) =>
  BunHttpServer.layer({ hostname: config.host, port: config.port });

/** The HTTP listener for the configured address; tests pass Bun on an ephemeral port. */
export type Listener = (config: ServerConfigShape) => ReturnType<typeof bunListener>;

/** The parts of the composition that reach outside the process; `ServerLive` passes the live ones. */
export interface ServerParts {
  readonly config: Layer.Layer<ServerConfig | AuthConfig | ClusterConfig | DbConfig | OtelConfig, Config.ConfigError>;
  readonly observability: Layer.Layer<never, never, OtelConfig>;
  readonly db: Layer.Layer<Db, SqlError, DbConfig>;
  readonly calendar: Layer.Layer<Calendar, never, Db>;
  readonly auth: Layer.Layer<AuthService, never, Db | AuthConfig>;
  readonly client: Layer.Layer<WorkflowEngine.WorkflowEngine, SqlError, ClusterConfig | DbConfig>;
  readonly listener: Listener;
}

/** Every group of the API, with its handlers. */
const GroupsLive = Layer.mergeAll(
  AuthGroupLive,
  InboxGroupLive,
  DecisionGroupLive,
  HandOffGroupLive,
  RecordExportGroupLive,
);

/**
 * The server: the routes on the listener, over the kernel's services. Requires nothing. Its output keeps the
 * services (`Pack` among them), so a test can read what the composition provides.
 */
export const composeServer = (parts: ServerParts) => {
  const base = Layer.mergeAll(packLayer(receiptPack), parts.calendar).pipe(Layer.provideMerge(parts.db));
  const records = Layer.mergeAll(Record.layer, Settings.layer).pipe(Layer.provideMerge(base));
  const services = Layer.mergeAll(
    Outbox.layer,
    Ladder.layer,
    Memory.layer,
    Reviews.layer,
    parts.auth,
    parts.client,
    UpdateHub.layer(RECORD_CHANNEL),
  ).pipe(Layer.provideMerge(records));
  const kernel = Inbox.layer(walk).pipe(Layer.provideMerge(services));
  const routes = HttpApiBuilder.layer(ReceiptApi).pipe(Layer.provide(GroupsLive), Layer.provide(SessionLive));
  // Built after the kernel's services: no listener on a database that was never bootstrapped.
  const listener = Layer.unwrap(
    Effect.gen(function* () {
      const calendar = yield* Calendar;
      yield* calendar.databaseMode;
      return parts.listener(yield* ServerConfig);
    }),
  );
  return HttpRouter.serve(routes, { disableListenLog: true }).pipe(
    Layer.provide(listener),
    Layer.provideMerge(kernel),
    Layer.provideMerge(parts.observability),
    Layer.provide(parts.config),
  );
};

/** The live server: configuration from the environment, OTLP, the database, the live Calendar, Bun. */
export const ServerLive = composeServer({
  config: Layer.mergeAll(
    ServerConfig.layer,
    AuthConfig.layer,
    InviteConfig.layer,
    ClusterConfig.layer,
    DbConfig.layer,
    OtelConfig.layer,
  ),
  observability: ObservabilityLive,
  db: Db.layer.pipe(Layer.provideMerge(DbLive)),
  calendar: Calendar.layer,
  auth: AuthLive,
  client: WorkflowClientLive,
  listener: bunListener,
});
