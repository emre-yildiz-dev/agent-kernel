import { Config, Context, Effect, Layer, Option, Schema } from "effect";
import { kernelOtlpHttpPort } from "./LocalServicesConfig.js";

export interface OtelConfigShape {
  /** OTLP over HTTP. Defaults to the compose Grafana stack on `KERNEL_OTLP_HTTP_PORT`. */
  readonly endpoint: string;
  readonly serviceName: string;
  readonly serviceVersion: string;
  readonly deploymentEnvironment: string;
  readonly metricExportIntervalMs: number;
  /**
   * `TELEMETRY_EXPORT`, default true so the developer's local Grafana keeps receiving. False: no OTLP exporter is
   * built and logs go to the console (REQ-419). The NixOS module always sets it, false unless the instance enables it.
   */
  readonly exportEnabled: boolean;
}

export class OtelConfig extends Context.Service<OtelConfig, OtelConfigShape>()("config/OtelConfig") {
  static layer = Layer.effect(
    OtelConfig,
    Config.all({
      endpoint: Config.NonEmptyString("OTEL_ENDPOINT").pipe(Config.option),
      otlpHttpPort: kernelOtlpHttpPort,
      serviceName: Config.NonEmptyString("OTEL_SERVICE_NAME").pipe(Config.withDefault("agent-kernel")),
      serviceVersion: Config.NonEmptyString("OTEL_SERVICE_VERSION").pipe(Config.withDefault("0.0.0")),
      deploymentEnvironment: Config.NonEmptyString("OTEL_DEPLOYMENT_ENV").pipe(Config.withDefault("local")),
      metricExportIntervalMs: Config.schema(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(1000)),
        "OTEL_METRIC_EXPORT_INTERVAL_MS",
      ).pipe(Config.withDefault(5000)),
      exportEnabled: Config.Boolean("TELEMETRY_EXPORT").pipe(Config.withDefault(true)),
    }).pipe(
      Effect.map(
        ({
          endpoint,
          otlpHttpPort,
          serviceName,
          serviceVersion,
          deploymentEnvironment,
          metricExportIntervalMs,
          exportEnabled,
        }) => ({
          endpoint: Option.getOrElse(endpoint, () => `http://localhost:${otlpHttpPort}`),
          serviceName,
          serviceVersion,
          deploymentEnvironment,
          metricExportIntervalMs,
          exportEnabled,
        }),
      ),
    ),
  );
}
