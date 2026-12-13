import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Config, Context, Effect, Layer, Option, Redacted, Schema } from "effect";
import { ConfigCheckFailed } from "./ConfigCheckFailed.js";

export interface AuthConfigShape {
  readonly secret: Redacted.Redacted<string>;
  readonly sessionIdleSeconds: number;
  readonly sessionAbsoluteSeconds: number;
  readonly sessionUpdateAgeSeconds: number;
  readonly sessionFreshAgeSeconds: number;
  readonly argon2MemoryCost: number;
  readonly argon2TimeCost: number;
  readonly argon2Parallelism: number;
  readonly hashConcurrency: number;
  readonly cookieSecure: boolean;
}

const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));

const positive = (name: string, fallback: number) =>
  Config.schema(PositiveInt, name).pipe(Config.withDefault(fallback));

/** The session secret's file name under `CREDENTIALS_DIRECTORY` (systemd `LoadCredential`, the host contract). */
export const SESSION_SECRET_FILE = "session-secret";

/** The file's content with one trailing `\n` or `\r\n` removed, as a file written by `echo` or an editor ends. */
export const stripOneNewline = (text: string): string =>
  text.endsWith("\r\n") ? text.slice(0, -2) : text.endsWith("\n") ? text.slice(0, -1) : text;

/**
 * The session secret has no default: a default signing secret would let anyone who reads the source forge a session.
 *
 * - With `CREDENTIALS_DIRECTORY` set and `<dir>/session-secret` present (the server on the box, REQ-416), the file's
 *   content is the secret, one trailing newline removed. An existing file that cannot be read dies with
 *   `ConfigCheckFailed(["session-secret"])`; the read error is not kept, so nothing of the file can leak through it.
 * - Otherwise `AUTH_SECRET`. The bootstrap unit's directory holds only `seed-passwords`, so it falls through to here.
 *
 * Missing or under 32 characters, the layer dies with `ConfigCheckFailed` naming the source the secret came from. The
 * length is checked after parsing, so the value is never unwrapped on the parse path.
 *
 * `cookieSecure` is true when `PUBLIC_ORIGIN` starts with `https://` (REQ-458), otherwise `AUTH_COOKIE_SECURE`. It
 * must be true when `NODE_ENV=production`. `NODE_ENV` and `PUBLIC_ORIGIN` are read for those rules only and are not
 * part of the shape.
 */
export class AuthConfig extends Context.Service<AuthConfig, AuthConfigShape>()("config/AuthConfig") {
  static layer = Layer.effect(
    AuthConfig,
    Config.all({
      nodeEnv: Config.String("NODE_ENV").pipe(Config.withDefault("development")),
      credentialsDirectory: Config.NonEmptyString("CREDENTIALS_DIRECTORY").pipe(Config.option),
      publicOrigin: Config.String("PUBLIC_ORIGIN").pipe(Config.withDefault("")),
      secret: Config.Redacted("AUTH_SECRET").pipe(Config.option),
      sessionIdleSeconds: positive("AUTH_SESSION_IDLE_SECONDS", 604800), // 7 days
      sessionAbsoluteSeconds: positive("AUTH_SESSION_ABSOLUTE_SECONDS", 2592000), // 30 days
      sessionUpdateAgeSeconds: positive("AUTH_SESSION_UPDATE_AGE_SECONDS", 86400), // 1 day
      sessionFreshAgeSeconds: positive("AUTH_SESSION_FRESH_AGE_SECONDS", 900), // 15 minutes
      argon2MemoryCost: positive("AUTH_ARGON2_MEMORY_COST", 65536),
      argon2TimeCost: positive("AUTH_ARGON2_TIME_COST", 3),
      argon2Parallelism: positive("AUTH_ARGON2_PARALLELISM", 1),
      hashConcurrency: positive("AUTH_HASH_CONCURRENCY", 4),
      cookieSecure: Config.Boolean("AUTH_COOKIE_SECURE").pipe(Config.withDefault(false)),
    }).pipe(
      Effect.flatMap(({ nodeEnv, credentialsDirectory, publicOrigin, secret: fromEnv, cookieSecure, ...rest }) => {
        const file = Option.map(credentialsDirectory, (dir) => join(dir, SESSION_SECRET_FILE));
        const fromFile = Option.isSome(file) && existsSync(file.value);
        let maybeSecret = fromEnv;
        if (fromFile) {
          try {
            maybeSecret = Option.some(Redacted.make(stripOneNewline(readFileSync(file.value, "utf8"))));
          } catch {
            return Effect.die(
              new ConfigCheckFailed({
                keys: [SESSION_SECRET_FILE],
                message: "the session-secret credential exists but cannot be read",
              }),
            );
          }
        }
        if (Option.isNone(maybeSecret) || Redacted.value(maybeSecret.value).length < 32) {
          return Effect.die(
            fromFile
              ? new ConfigCheckFailed({
                  keys: [SESSION_SECRET_FILE],
                  message: "the session-secret credential must hold at least 32 characters",
                })
              : new ConfigCheckFailed({
                  keys: ["AUTH_SECRET"],
                  message: "AUTH_SECRET must be set, at least 32 characters",
                }),
          );
        }
        const parsed = {
          secret: maybeSecret.value,
          ...rest,
          cookieSecure: publicOrigin.startsWith("https://") || cookieSecure,
        };
        if (nodeEnv === "production" && !parsed.cookieSecure) {
          return Effect.die(
            new ConfigCheckFailed({
              keys: ["NODE_ENV", "AUTH_COOKIE_SECURE"],
              message: "AUTH_COOKIE_SECURE must be true when NODE_ENV=production",
            }),
          );
        }
        return Effect.succeed(parsed);
      }),
    ),
  );
}
