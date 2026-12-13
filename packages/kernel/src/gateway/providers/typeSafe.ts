/**
 * The TypeSafe provider layer (story 28, AD-10 rule 4, AD-22): the scoring model through `@effect/ai-typesafe`'s
 * `DecisionModel`, on the fetch HTTP client. The endpoint and the key come from `@kernel/config`'s `TypeSafeConfig`;
 * the model id comes from the scoring setting (AD-10), never from this file.
 *
 * Resolution reads the config. With no key, or a config that does not read, it refuses with `ProviderUnavailable`;
 * the gateway resolves a provider before it records anything, so a refused call leaves no event.
 *
 * The library sends each `Decision.Image` as a base64 asset of the stored bytes with its format, never a URL, and
 * neither it nor this file resizes or re-encodes an image (INV-25). It refuses a type other than PNG or JPEG with
 * `InvalidUserInputError` before any request. The client has no retry of its own: the gateway owns retries.
 *
 * TypeSafe serves decisions only, so the language-model half refuses every call with a non-retryable
 * `InvalidRequestError`.
 */
import { TypeSafeClient, TypeSafeDecisionModel } from "@effect/ai-typesafe";
import { TypeSafeConfig } from "@kernel/config/TypeSafeConfig";
import { Effect, Layer, Option, type Redacted, Stream } from "effect";
import { AiError, LanguageModel } from "effect/ai";
import { FetchHttpClient } from "effect/http";
import { ProviderUnavailable } from "../errors.js";
import type { ProviderLayer } from "../providers.js";

/** Where a TypeSafe-protocol endpoint is and the key it takes. No URL: the client's own default. */
export interface TypeSafeRoute {
  readonly apiUrl?: string | undefined;
  readonly apiKey: Redacted.Redacted<string>;
}

const decisionsOnly = (method: string): AiError.AiError =>
  AiError.make({
    module: "TypeSafeProvider",
    method,
    reason: new AiError.InvalidRequestError({ description: "TypeSafe serves decisions only" }),
  });

/** The language-model half: every call refused, never retried. */
const refusingLanguageModel = Layer.effect(
  LanguageModel.LanguageModel,
  LanguageModel.make({
    generateText: () => Effect.fail(decisionsOnly("generateText")),
    streamText: () => Stream.fail(decisionsOnly("streamText")),
  }),
);

/**
 * The provider layer of a TypeSafe-protocol endpoint: TypeSafe's own API, or any endpoint that speaks its protocol
 * (the live probe points it at OpenCode Go). The model id is the one the gateway hands it.
 */
export const typeSafeDecisions =
  (route: TypeSafeRoute): ProviderLayer<never> =>
  (modelId) =>
    Layer.mergeAll(TypeSafeDecisionModel.layer({ model: modelId }), refusingLanguageModel).pipe(
      Layer.provide(TypeSafeClient.layer({ apiKey: route.apiKey, apiUrl: route.apiUrl })),
      Layer.provide(FetchHttpClient.layer),
    );

export const typeSafe: Effect.Effect<ProviderLayer<never>, ProviderUnavailable> = Effect.gen(function* () {
  const config = yield* TypeSafeConfig;
  if (Option.isNone(config.apiKey)) return yield* new ProviderUnavailable();
  return typeSafeDecisions({ apiUrl: Option.getOrUndefined(config.baseUrl), apiKey: config.apiKey.value });
}).pipe(
  Effect.provide(TypeSafeConfig.layer),
  Effect.mapError(() => new ProviderUnavailable()),
);
