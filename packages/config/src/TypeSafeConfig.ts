import { Config, Context, Effect, Layer, type Option, type Redacted } from "effect";

/**
 * TypeSafe's own API for the scoring model. `@effect/ai-typesafe`'s client takes exactly these two options, an API
 * key and an API URL; with no URL it uses its built-in default. Both are optional here.
 */
export interface TypeSafeConfigShape {
  readonly baseUrl: Option.Option<string>;
  readonly apiKey: Option.Option<Redacted.Redacted<string>>;
}

export class TypeSafeConfig extends Context.Service<TypeSafeConfig, TypeSafeConfigShape>()("config/TypeSafeConfig") {
  static layer = Layer.effect(
    TypeSafeConfig,
    Config.all({
      baseUrl: Config.NonEmptyString("TYPESAFE_BASE_URL").pipe(Config.option),
      apiKey: Config.Redacted("TYPESAFE_API_KEY").pipe(Config.option),
    }).pipe(Effect.map(({ baseUrl, apiKey }) => ({ baseUrl, apiKey }))),
  );
}
