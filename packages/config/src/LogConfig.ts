import { Config, Context, Effect, Layer } from "effect";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogConfigShape {
  readonly level: LogLevel;
}

export class LogConfig extends Context.Service<LogConfig, LogConfigShape>()("config/LogConfig") {
  static layer = Layer.effect(
    LogConfig,
    Config.Literals(["debug", "info", "warn", "error"], "LOG_LEVEL").pipe(
      Config.withDefault("info" as const),
      Effect.map((level) => ({ level })),
    ),
  );
}
