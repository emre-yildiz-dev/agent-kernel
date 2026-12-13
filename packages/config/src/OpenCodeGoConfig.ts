import { Config, Context, Effect, Layer, type Option, type Redacted } from "effect";

/** The OpenAI-compatible route to OpenCode Go. The key is optional: without it the provider is not available. */
export interface OpenCodeGoConfigShape {
  readonly baseUrl: string;
  readonly apiKey: Option.Option<Redacted.Redacted<string>>;
}

export class OpenCodeGoConfig extends Context.Service<OpenCodeGoConfig, OpenCodeGoConfigShape>()(
  "config/OpenCodeGoConfig",
) {
  static layer = Layer.effect(
    OpenCodeGoConfig,
    Config.all({
      baseUrl: Config.NonEmptyString("OPENCODE_GO_BASE_URL").pipe(Config.withDefault("https://opencode.ai/zen/go/v1")),
      apiKey: Config.Redacted("OPENCODE_GO_API_KEY").pipe(Config.option),
    }).pipe(Effect.map(({ baseUrl, apiKey }) => ({ baseUrl, apiKey }))),
  );
}
