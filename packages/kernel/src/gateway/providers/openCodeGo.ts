/**
 * The OpenCode Go provider layer (story 63, REQ-233, AD-10 rule 4, AD-22): extraction and decision runs through
 * `@effect/ai-openai-compat`'s `LanguageModel` over chat completions (`POST <base>/chat/completions`).
 *
 * - The base URL and the key come from `@kernel/config`'s `OpenCodeGoConfig`; the model id comes from a setting or a
 *   bundle version (AD-10), never from this file.
 * - Resolution reads the config. With no key, or a config that does not read, it refuses with `ProviderUnavailable`;
 *   the gateway resolves a provider before it records anything, so a refused call leaves no event.
 * - The key goes as `Authorization: Bearer`. OpenCode Go refuses a request without `x-opencode-session` (400
 *   `MissingSessionID`), and the value must be stable per conversation: it is the call's `session`, the run id the
 *   gateway hands it (nothing else: no job id, no user). Every request also names the kernel in `User-Agent`
 *   (`agent-kernel/<version>`, the version of this package).
 * - No trace header leaves for the provider: `transformClient` turns trace propagation off (`withoutTracePropagation`).
 * - The call's output cap becomes `max_output_tokens`, which the library sends as chat completions' `max_tokens`.
 * - Structured output goes as `response_format` of type `json_schema`, strict, named after the Schema's identifier;
 *   the library encodes the schema with `toCodecOpenAI`, so the gateway's codec table names that codec for this
 *   provider (`providers.ts`).
 * - The library sends a file part's bytes as a base64 `data:` URL, the only image form chat completions takes, never
 *   a fetchable URL; neither it nor this file resizes or re-encodes an image (INV-25).
 * - The client has no retry of its own: the gateway owns retries.
 *
 * OpenCode Go serves language models only here (the scoring model has its own route), so the decision half refuses
 * every call with a non-retryable `InvalidRequestError`.
 */
import { OpenAiClient, OpenAiLanguageModel } from "@effect/ai-openai-compat";
import { OpenCodeGoConfig } from "@kernel/config/OpenCodeGoConfig";
import { Effect, Layer, Option, type Redacted } from "effect";
import { AiError, DecisionModel } from "effect/ai";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import pkg from "../../../package.json" with { type: "json" };
import { ProviderUnavailable } from "../errors.js";
import type { CallLimits, ProviderLayer } from "../providers.js";
import { withoutTracePropagation } from "./bedrock.js";

/** What every request names the kernel as: `agent-kernel/<version>`, the version of `@kernel/kernel`. */
export const USER_AGENT = `agent-kernel/${pkg.version}`;

/** The header OpenCode Go routes a conversation by. */
export const SESSION_HEADER = "x-opencode-session";

const languageModelsOnly = (method: string): AiError.AiError =>
  AiError.make({
    module: "OpenCodeGoProvider",
    method,
    reason: new AiError.InvalidRequestError({ description: "OpenCode Go serves language models only here" }),
  });

/** The decision half: every call refused, never retried. */
const refusingDecisionModel = Layer.effect(
  DecisionModel.DecisionModel,
  DecisionModel.make({ decide: () => Effect.fail(languageModelsOnly("decide")) }),
);

/** The client transform of one call: the session (when given) and the user agent on every request, no trace header. */
const transformFor =
  (call: CallLimits) =>
  (client: HttpClient.HttpClient): HttpClient.HttpClient =>
    withoutTracePropagation(
      HttpClient.mapRequest(client, (request) =>
        request.pipe(
          HttpClientRequest.setHeader("user-agent", USER_AGENT),
          call.session === undefined
            ? (r: HttpClientRequest.HttpClientRequest) => r
            : HttpClientRequest.setHeader(SESSION_HEADER, call.session),
        ),
      ),
    );

/** The provider layer over `baseUrl`, the key and the transport `http`. The client is built per call, with its limits. */
export const openCodeGoModels =
  (options: {
    readonly baseUrl: string;
    readonly apiKey: Redacted.Redacted<string>;
    readonly http: Layer.Layer<HttpClient.HttpClient>;
  }): ProviderLayer<never> =>
  (modelId, call) =>
    Layer.merge(
      OpenAiLanguageModel.layer({
        model: modelId,
        config: call.outputCap === undefined ? {} : { max_output_tokens: call.outputCap },
      }).pipe(
        Layer.provide(
          OpenAiClient.layer({
            apiUrl: options.baseUrl,
            apiKey: options.apiKey,
            transformClient: transformFor(call),
          }).pipe(Layer.provide(options.http)),
        ),
      ),
      refusingDecisionModel,
    );

/** The registry's entry: `OpenCodeGoConfig` from the environment, the fetch transport. */
export const openCodeGo: Effect.Effect<ProviderLayer<never>, ProviderUnavailable> = Effect.gen(function* () {
  const config = yield* OpenCodeGoConfig;
  if (Option.isNone(config.apiKey)) return yield* new ProviderUnavailable();
  return openCodeGoModels({ baseUrl: config.baseUrl, apiKey: config.apiKey.value, http: FetchHttpClient.layer });
}).pipe(
  Effect.provide(OpenCodeGoConfig.layer),
  Effect.mapError(() => new ProviderUnavailable()),
);
