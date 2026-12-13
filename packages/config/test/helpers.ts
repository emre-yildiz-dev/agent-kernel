import { Cause, ConfigProvider, Effect, Exit, Layer } from "effect";
import { ConfigCheckFailed } from "../src/ConfigCheckFailed.js";

export const SECRET = "x".repeat(32);

/** Builds a config layer against a fixed map of variables, as the environment would hold them. */
export const build = <I, S>(
  service: Effect.Effect<S, never, I>,
  layer: Layer.Layer<I, unknown>,
  env: Record<string, string>,
) => Effect.provide(service, layer.pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })))));

/** The keys of the ConfigCheckFailed defect an exit carries, if any. */
export const checkFailedKeys = (exit: Exit.Exit<unknown, unknown>): ReadonlyArray<string> | undefined => {
  if (Exit.isSuccess(exit)) return undefined;
  const squashed = Cause.squash(exit.cause);
  return squashed instanceof ConfigCheckFailed ? squashed.keys : undefined;
};
