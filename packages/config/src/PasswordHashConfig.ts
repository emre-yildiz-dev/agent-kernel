import { Config, Context, Effect, Layer, Schema } from "effect";
import { AuthConfig } from "./AuthConfig.js";

/**
 * The password hasher's settings without the session secret (story 73, REQ-460): the bootstrap hashes the seed
 * passwords and must run with `AUTH_SECRET` unset. The same keys and defaults as `AuthConfig`.
 */
export interface PasswordHashConfigShape {
  readonly argon2MemoryCost: number;
  readonly argon2TimeCost: number;
  readonly argon2Parallelism: number;
  readonly hashConcurrency: number;
}

const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));

const positive = (name: string, fallback: number) =>
  Config.schema(PositiveInt, name).pipe(Config.withDefault(fallback));

export class PasswordHashConfig extends Context.Service<PasswordHashConfig, PasswordHashConfigShape>()(
  "config/PasswordHashConfig",
) {
  /** Reads `AUTH_ARGON2_*` and `AUTH_HASH_CONCURRENCY` with `AuthConfig`'s defaults. Never reads `AUTH_SECRET`. */
  static layer = Layer.effect(
    PasswordHashConfig,
    Config.all({
      argon2MemoryCost: positive("AUTH_ARGON2_MEMORY_COST", 65536),
      argon2TimeCost: positive("AUTH_ARGON2_TIME_COST", 3),
      argon2Parallelism: positive("AUTH_ARGON2_PARALLELISM", 1),
      hashConcurrency: positive("AUTH_HASH_CONCURRENCY", 4),
    }).pipe(Effect.map((config): PasswordHashConfigShape => config)),
  );

  /** The hasher's settings out of a full `AuthConfig`, for the server, which has the secret anyway. */
  static fromAuthConfig: Layer.Layer<PasswordHashConfig, never, AuthConfig> = Layer.effect(
    PasswordHashConfig,
    Effect.map(AuthConfig, (auth) => ({
      argon2MemoryCost: auth.argon2MemoryCost,
      argon2TimeCost: auth.argon2TimeCost,
      argon2Parallelism: auth.argon2Parallelism,
      hashConcurrency: auth.hashConcurrency,
    })),
  );
}
