/**
 * The Bedrock provider layer (story 27, REQ-143, AD-1, AD-10 rule 4, AD-22): extraction and decision runs through
 * `@effect/ai-amazon-bedrock`'s `LanguageModel` over the Converse API. Ported and trimmed from the template's Bedrock
 * binding (`packages/ai/src/llm/BedrockLive.ts`, AD-1): its crypto layers, its trace-propagation switch, its credential
 * cache and its explicit / IAM-role split. Streaming is not ported: the gateway calls `generateObject` only.
 *
 * - The region and the keys come from `@kernel/config`'s `BedrockConfig`; the model id comes from a setting or a bundle
 *   version (AD-10), never from this file.
 * - Resolution reads the config. A config that does not read (explicit mode without both keys; api-key mode without
 *   its key, or with the key pair beside it: each dies in the config layer) refuses with `ProviderUnavailable`; the gateway resolves a provider before it records anything, so a
 *   refused call leaves no event.
 * - The call's output cap becomes `inferenceConfig.maxTokens`.
 * - A schema over Bedrock's counted limits (16 union-typed, 24 optional parameters: the analyst's planned query) goes
 *   out with no native output schema, its JSON schema sent as text (story 69 fix, `bedrockWire.ts`). Every other
 *   schema goes out native, as the binding builds it.
 * - Structured output is native (`structuredOutputs: true`): the object's JSON schema (still `toCodecAnthropic`'s, so
 *   the gateway's codec decode is unchanged) goes as Converse's `outputConfig.textFormat`, and the answer comes back as
 *   text. The library's default, a forced object tool (`toolChoice` of type `tool`), is refused by Claude Sonnet 5.5 and
 *   Opus 5.5 on Bedrock with a 400. No tool and no tool choice is sent.
 * - On Bedrock these models are called through an inference-profile id (the `us.`-prefixed form, from the settings);
 *   the bare id has no on-demand throughput.
 * - The client signs with SigV4 on WebCrypto's `Digest` and `Mac`; no platform dependency is added.
 * - No trace header leaves for the provider: `transformClient` turns `HttpClient.TracerPropagationEnabled` off for
 *   every request the client sends.
 * - API-key mode hands the client the Bedrock API key (`Redacted`), which it sends as `Authorization: Bearer`; no
 *   request is signed and the chain is never asked. The client still requires `Digest` and `Mac`.
 * - Explicit mode maps the three keys straight to the client (secret and token stay `Redacted`). IAM-role mode plugs
 *   the AWS credential chain into the client's `credentials` effect, cached on success only; the SDK is loaded by a
 *   dynamic import on first use, so explicit mode and every test never load it.
 * - The library sends a file part as a Converse `image` block of the stored bytes with its format, never a URL, and
 *   neither it nor this file resizes or re-encodes an image (INV-25).
 *
 * Bedrock serves language models only here, so the decision half refuses every call with a non-retryable
 * `InvalidRequestError`.
 */
import { AmazonBedrockClient, AmazonBedrockLanguageModel } from "@effect/ai-amazon-bedrock";
import { BedrockConfig, type BedrockConfigShape } from "@kernel/config/BedrockConfig";
import { ConfigCheckFailed } from "@kernel/config/ConfigCheckFailed";
import { Cause, Clock, Duration, Effect, Exit, Layer, Option, Redacted } from "effect";
import { AiError, DecisionModel } from "effect/ai";
import { Digest, Mac, SecureRandom } from "effect/crypto";
import { FetchHttpClient, HttpClient } from "effect/http";
import { ProviderUnavailable } from "../errors.js";
import type { ProviderLayer } from "../providers.js";
import { wireSchemaTransport } from "./bedrockWire.js";

/** `Digest` and `Mac` (with `SecureRandom`) on WebCrypto: what the Bedrock client signs with. */
export const BedrockCryptoLive: Layer.Layer<Digest.Digest | Mac.Mac> = Layer.merge(
  Digest.layerWebCrypto,
  Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
);

/** The client transform that turns trace propagation off for every request it sends. */
export const withoutTracePropagation = (client: HttpClient.HttpClient): HttpClient.HttpClient =>
  HttpClient.transformResponse(client, (send) =>
    Effect.provideService(send, HttpClient.TracerPropagationEnabled, false),
  );

/** What an AWS credential provider resolves to: the shape of the SDK's `AwsCredentialIdentity`. */
export interface ChainCredentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string | undefined;
  readonly expiration?: Date | undefined;
}

const FIVE_MINUTES = 5 * 60_000;
const ONE_MINUTE = 60_000;

/** How long credentials fetched at `fetchedAt` may be reused: `min(5 min, expiration - fetchedAt - 1 min)`, >= 0. */
export const credentialsTtlMillis = (fetchedAt: number, expiration: Date | undefined): number =>
  expiration === undefined
    ? FIVE_MINUTES
    : Math.max(0, Math.min(FIVE_MINUTES, expiration.getTime() - fetchedAt - ONE_MINUTE));

/** A chain lookup that failed. Nothing of the chain's own error is kept. */
const credentialsUnavailable = AiError.make({
  module: "BedrockProvider",
  method: "credentials",
  reason: new AiError.AuthenticationError({
    kind: "MissingKey",
    description: "The AWS credential chain resolved no credentials",
  }),
});

/**
 * The client's `credentials` effect over `chain`, cached on SUCCESS only: a success for
 * `min(5 minutes, expiration - now - 1 minute)`, a failure for zero, so the next request asks again.
 */
export const cachedCredentials = (
  chain: () => Promise<ChainCredentials>,
): Effect.Effect<Effect.Effect<AmazonBedrockClient.Credentials, AiError.AiError>> => {
  const load = Effect.gen(function* () {
    const credentials = yield* Effect.tryPromise({ try: () => chain(), catch: () => credentialsUnavailable });
    const fetchedAt = yield* Clock.currentTimeMillis;
    return { credentials, ttl: credentialsTtlMillis(fetchedAt, credentials.expiration) };
  });
  return Effect.map(
    Effect.cachedWithTTL(load, (exit) => (Exit.isSuccess(exit) ? Duration.millis(exit.value.ttl) : Duration.zero)),
    (cached) =>
      Effect.map(
        cached,
        ({ credentials }): AmazonBedrockClient.Credentials => ({
          accessKeyId: credentials.accessKeyId,
          secretAccessKey: credentials.secretAccessKey,
          sessionToken: credentials.sessionToken,
        }),
      ),
  );
};

/** The real chain. Loaded on first use only, so nothing but IAM-role mode ever imports the AWS SDK. */
const nodeProviderChain = async (): Promise<ChainCredentials> => {
  const { fromNodeProviderChain } = await import("@aws-sdk/credential-providers");
  return fromNodeProviderChain()();
};

/**
 * The real chain's cached credentials, made once per process on first use: a `ProviderLayer` is built per attempt
 * and the registry entry is resolved per call, so a cache made there would ask the chain on every call.
 */
let nodeChainCredentials: Effect.Effect<AmazonBedrockClient.Credentials, AiError.AiError> | undefined;
const sharedNodeChainCredentials = Effect.suspend(() =>
  nodeChainCredentials === undefined
    ? Effect.map(cachedCredentials(nodeProviderChain), (credentials) => {
        nodeChainCredentials ??= credentials;
        return nodeChainCredentials;
      })
    : Effect.succeed(nodeChainCredentials),
);

/** Explicit mode's client options. `BedrockConfig` refuses explicit mode without both keys. */
const explicitKeys = (config: BedrockConfigShape): Partial<AmazonBedrockClient.Options> =>
  Option.isSome(config.accessKeyId) && Option.isSome(config.secretAccessKey)
    ? {
        accessKeyId: Redacted.value(config.accessKeyId.value),
        secretAccessKey: config.secretAccessKey.value,
        sessionToken: Option.getOrUndefined(config.sessionToken),
      }
    : {};

/** API-key mode's client options: the Bedrock API key alone, sent as a bearer token. `BedrockConfig` refuses the mode
 * without the key, and with the key pair or a session token beside it. */
const apiKeyOnly = (config: BedrockConfigShape): Partial<AmazonBedrockClient.Options> =>
  Option.isSome(config.apiKey) ? { apiKey: config.apiKey.value } : {};

/**
 * The client's authentication for each mode. Only api-key mode passes `apiKey`: the client prefers it over every
 * other credential, so the other modes never carry it.
 */
const authenticationOf = (
  config: BedrockConfigShape,
  credentialChain: (() => Promise<ChainCredentials>) | undefined,
): Effect.Effect<Partial<AmazonBedrockClient.Options>> => {
  switch (config.credentialsMode) {
    case "explicit":
      return Effect.succeed(explicitKeys(config));
    case "api-key":
      return Effect.succeed(apiKeyOnly(config));
    case "iam-role":
      return Effect.map(
        credentialChain === undefined ? sharedNodeChainCredentials : cachedCredentials(credentialChain),
        (credentials) => ({ credentials }),
      );
  }
};

const languageModelsOnly = (method: string): AiError.AiError =>
  AiError.make({
    module: "BedrockProvider",
    method,
    reason: new AiError.InvalidRequestError({ description: "Bedrock serves language models only" }),
  });

/** The decision half: every call refused, never retried. */
const refusingDecisionModel = Layer.effect(
  DecisionModel.DecisionModel,
  DecisionModel.make({ decide: () => Effect.fail(languageModelsOnly("decide")) }),
);

/**
 * The provider layer over `config` and the transport `http`. `credentialChain` replaces the AWS SDK's chain in
 * IAM-role mode, for tests, which must never invoke the real one. The credentials effect is made once here and shared
 * by every attempt the layer builds.
 */
export const bedrockModels = (options: {
  readonly config: BedrockConfigShape;
  readonly http: Layer.Layer<HttpClient.HttpClient>;
  readonly credentialChain?: () => Promise<ChainCredentials>;
}): Effect.Effect<ProviderLayer<never>> =>
  Effect.gen(function* () {
    const { config, http } = options;
    const authentication = yield* authenticationOf(config, options.credentialChain);
    const client = AmazonBedrockClient.layer({
      region: config.region,
      ...authentication,
      transformClient: withoutTracePropagation,
    }).pipe(Layer.provide(Layer.merge(wireSchemaTransport(http), BedrockCryptoLive)));
    return (modelId, call) =>
      Layer.merge(
        AmazonBedrockLanguageModel.layer({
          model: modelId,
          config: {
            structuredOutputs: true,
            ...(call.outputCap === undefined ? {} : { inferenceConfig: { maxTokens: call.outputCap } }),
          },
        }).pipe(Layer.provide(client)),
        refusingDecisionModel,
      );
  });

/** The registry's entry: `BedrockConfig` from the environment, the fetch transport. */
export const bedrock: Effect.Effect<ProviderLayer<never>, ProviderUnavailable> = Effect.gen(function* () {
  const config = yield* BedrockConfig;
  return yield* bedrockModels({ config, http: FetchHttpClient.layer });
}).pipe(
  Effect.provide(BedrockConfig.layer),
  // A mode's missing or mixed keys are a defect of the config layer: caught with every other failure. Its rule is
  // logged (keys and the rule's constant message, never a value), so the operator learns which variables to set or clear.
  Effect.catchCause((cause) => {
    if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause as Cause.Cause<never>);
    const reason = Cause.squash(cause);
    return (
      reason instanceof ConfigCheckFailed
        ? Effect.logWarning(`Bedrock config refused: ${reason.message}`).pipe(
            Effect.annotateLogs({ keys: reason.keys.join(",") }),
          )
        : Effect.void
    ).pipe(Effect.andThen(Effect.fail(new ProviderUnavailable())));
  }),
);
