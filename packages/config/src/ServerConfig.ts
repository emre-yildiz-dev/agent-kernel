import { Config, Context, Effect, Layer, type Option, Schema } from "effect";

export interface ServerConfigShape {
  /** `PORT`, default 3000. The NixOS module sets it per instance (REQ-457). */
  readonly port: number;
  /** `HOST`, default 127.0.0.1: the address the server binds (REQ-451). Only the proxy on the same host reaches it. */
  readonly host: string;
  /** `PUBLIC_ORIGIN`, e.g. `https://kernel.techmr.org`: the instance's public origin, for origin checks and cookies. */
  readonly publicOrigin: Option.Option<string>;
  readonly corsOrigins: ReadonlyArray<string>;
  readonly corsMaxAge: number;
}

export class ServerConfig extends Context.Service<ServerConfig, ServerConfigShape>()("config/ServerConfig") {
  static layer = Layer.effect(
    ServerConfig,
    Config.all({
      port: Config.Port("PORT").pipe(Config.withDefault(3000)),
      host: Config.NonEmptyString("HOST").pipe(Config.withDefault("127.0.0.1")),
      publicOrigin: Config.NonEmptyString("PUBLIC_ORIGIN").pipe(Config.option),
      corsOrigins: Config.String("SERVER_CORS_ORIGINS").pipe(
        Config.map((s) => s.split(",").map((o) => o.trim())),
        Config.withDefault(["http://localhost:5173"]),
      ),
      corsMaxAge: Config.schema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)), "SERVER_CORS_MAX_AGE").pipe(
        Config.withDefault(86400),
      ),
    }).pipe(
      Effect.map(({ port, host, publicOrigin, corsOrigins, corsMaxAge }) => ({
        port,
        host,
        publicOrigin,
        corsOrigins,
        corsMaxAge,
      })),
    ),
  );
}
