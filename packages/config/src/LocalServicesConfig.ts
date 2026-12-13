import { Config, Context, Effect, Layer } from "effect";

/**
 * Host ports of the local services in `docker-compose.yml`. The compose file reads the same variables with the same
 * defaults, so the database URL and the OTLP endpoint below cannot drift from where the containers listen.
 */
export const kernelPgPort = Config.Port("KERNEL_PG_PORT").pipe(Config.withDefault(25432));
export const kernelOtlpHttpPort = Config.Port("KERNEL_OTLP_HTTP_PORT").pipe(Config.withDefault(24318));

export interface LocalServicesConfigShape {
  readonly pgPort: number;
  readonly otlpHttpPort: number;
}

export class LocalServicesConfig extends Context.Service<LocalServicesConfig, LocalServicesConfigShape>()(
  "config/LocalServicesConfig",
) {
  static layer = Layer.effect(
    LocalServicesConfig,
    Config.all({ pgPort: kernelPgPort, otlpHttpPort: kernelOtlpHttpPort }).pipe(
      Effect.map(({ pgPort, otlpHttpPort }) => ({ pgPort, otlpHttpPort })),
    ),
  );
}
