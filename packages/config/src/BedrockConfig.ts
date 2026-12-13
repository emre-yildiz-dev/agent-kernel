import { Config, Context, Effect, Layer, Option, type Redacted } from "effect";
import { ConfigCheckFailed } from "./ConfigCheckFailed.js";

/**
 * How the worker reaches Amazon Bedrock. No model id, temperature or token limit lives here: model references are
 * settings or part of a bundle version, never environment.
 *
 * - `iam-role`: the AWS credential chain, SigV4.
 * - `explicit`: the key pair (and a session token with temporary keys), SigV4.
 * - `api-key`: a Bedrock API key, `AWS_BEARER_TOKEN_BEDROCK`, sent as a bearer token. It takes the key alone: the
 *   key pair or a session token beside it is refused, so a request never depends on which of two credentials wins.
 */
export interface BedrockConfigShape {
  readonly region: string;
  readonly credentialsMode: "iam-role" | "explicit" | "api-key";
  readonly accessKeyId: Option.Option<Redacted.Redacted<string>>;
  readonly secretAccessKey: Option.Option<Redacted.Redacted<string>>;
  /** Explicit mode only: the session token that goes with temporary keys. */
  readonly sessionToken: Option.Option<Redacted.Redacted<string>>;
  /** API-key mode only: the Bedrock API key. */
  readonly apiKey: Option.Option<Redacted.Redacted<string>>;
}

/** The rule across keys each mode carries; `undefined` when the settings pass. Names keys, never quotes a value. */
const refusalOf = (parsed: BedrockConfigShape): ConfigCheckFailed | undefined => {
  switch (parsed.credentialsMode) {
    case "explicit":
      return Option.isNone(parsed.accessKeyId) || Option.isNone(parsed.secretAccessKey)
        ? new ConfigCheckFailed({
            keys: ["BEDROCK_CREDENTIALS_MODE", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"],
            message:
              "BEDROCK_CREDENTIALS_MODE=explicit requires both AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY to be set",
          })
        : undefined;
    case "api-key":
      if (Option.isNone(parsed.apiKey)) {
        return new ConfigCheckFailed({
          keys: ["BEDROCK_CREDENTIALS_MODE", "AWS_BEARER_TOKEN_BEDROCK"],
          message: "BEDROCK_CREDENTIALS_MODE=api-key requires AWS_BEARER_TOKEN_BEDROCK to be set",
        });
      }
      return Option.isSome(parsed.accessKeyId) ||
        Option.isSome(parsed.secretAccessKey) ||
        Option.isSome(parsed.sessionToken)
        ? new ConfigCheckFailed({
            keys: ["BEDROCK_CREDENTIALS_MODE", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"],
            message:
              "BEDROCK_CREDENTIALS_MODE=api-key takes AWS_BEARER_TOKEN_BEDROCK alone: leave AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY and AWS_SESSION_TOKEN unset",
          })
        : undefined;
    case "iam-role":
      return undefined;
  }
};

export class BedrockConfig extends Context.Service<BedrockConfig, BedrockConfigShape>()("config/BedrockConfig") {
  static layer = Layer.effect(
    BedrockConfig,
    Config.all({
      region: Config.NonEmptyString("AWS_REGION").pipe(Config.withDefault("us-east-1")),
      credentialsMode: Config.Literals(["iam-role", "explicit", "api-key"], "BEDROCK_CREDENTIALS_MODE").pipe(
        Config.withDefault("iam-role" as const),
      ),
      accessKeyId: Config.Redacted("AWS_ACCESS_KEY_ID").pipe(Config.option),
      secretAccessKey: Config.Redacted("AWS_SECRET_ACCESS_KEY").pipe(Config.option),
      sessionToken: Config.Redacted("AWS_SESSION_TOKEN").pipe(Config.option),
      apiKey: Config.Redacted("AWS_BEARER_TOKEN_BEDROCK").pipe(Config.option),
    }).pipe(
      Effect.flatMap((parsed) => {
        const refusal = refusalOf(parsed);
        return refusal === undefined ? Effect.succeed(parsed) : Effect.die(refusal);
      }),
    ),
  );
}
