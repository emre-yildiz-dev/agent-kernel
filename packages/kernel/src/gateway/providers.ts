/**
 * The provider registry (story 14, REQ-095, AD-10 rule 4): one entry per provider name of `ModelReference`. A provider
 * layer turns a model id into both model services. The scripted provider is a slot that `Gateway.layer` fills from
 * its argument (the worker in simulation mode, and tests); the real providers live in `providers/` (Bedrock 27,
 * TypeSafe 28, OpenCode Go 63).
 *
 * `overrides` replace registry entries (story 27): a test hands the gateway a provider over a stub transport, so no
 * non-live test reaches a real endpoint or the AWS credential chain. Production compositions pass none.
 *
 * `providerCodecs` (story 27, REQ-487): the structured-output codec each provider's binding decodes its answer with.
 * The gateway's `strict` re-decode reads the raw text through the same codec, so an answer the binding accepts (the
 * Anthropic codec's `null` for an absent optional key) is read as the binding read it.
 */
import type { Provider } from "@kernel/domain/vocabulary";
import { Effect, type Layer } from "effect";
import type { DecisionModel } from "effect/ai";
import { LanguageModel } from "effect/ai";
import { toCodecAnthropic } from "effect/ai/AnthropicStructuredOutput";
import { toCodecOpenAI } from "effect/ai/OpenAiStructuredOutput";
import { ProviderUnavailable } from "./errors.js";
import { bedrock } from "./providers/bedrock.js";
import { openCodeGo } from "./providers/openCodeGo.js";
import { typeSafe } from "./providers/typeSafe.js";

/**
 * What the gateway hands a provider layer for one call (story 15, AD-8). `outputCap`: the smaller of the output
 * tokens the run's remaining budget buys and the model's own maximum (REQ-514); absent when the reference is unpriced
 * or the call is a scoring call. A real provider maps it to its own config (Bedrock `inferenceConfig.maxTokens`,
 * openai-compat `max_output_tokens`): `effect/ai`'s `ProviderOptions` has no output-cap field, so the gateway owns
 * this carrier.
 */
export interface CallLimits {
  readonly outputCap?: number;
  /**
   * One stable value per run, for providers that route by conversation (story 63: OpenCode Go's
   * `x-opencode-session`). The gateway hands the run id; a scoring call has none.
   */
  readonly session?: string;
}

/**
 * A provider layer: from a model id (read from a setting or a bundle version, AD-10) and the call's limits to both
 * model services. Built once per attempt, with that attempt's limits.
 */
export type ProviderLayer<R> = (
  modelId: string,
  call: CallLimits,
) => Layer.Layer<LanguageModel.LanguageModel | DecisionModel.DecisionModel, never, R>;

/** Every provider name to its layer, or `ProviderUnavailable` when none serves it. Resolving one calls no layer. */
export type ProviderRegistry<R> = { readonly [K in Provider]: Effect.Effect<ProviderLayer<R>, ProviderUnavailable> };

/** Registry entries that replace the defaults: a provider over a stub transport, in tests. */
export type ProviderOverrides = { readonly [K in Provider]?: Effect.Effect<ProviderLayer<never>, ProviderUnavailable> };

/** The registry, with the scripted slot filled by `scripted` when given, and `overrides` in place of the defaults. */
export const providerRegistry = <R>(
  scripted: ProviderLayer<R> | undefined,
  overrides: ProviderOverrides = {},
): ProviderRegistry<R> => ({
  bedrock: overrides.bedrock ?? bedrock,
  "opencode-go": overrides["opencode-go"] ?? openCodeGo,
  typesafe: overrides.typesafe ?? typeSafe,
  scripted:
    overrides.scripted ?? (scripted === undefined ? Effect.fail(new ProviderUnavailable()) : Effect.succeed(scripted)),
});

/**
 * The structured-output codec of each provider's binding. Bedrock: `@effect/ai-amazon-bedrock` passes
 * `toCodecAnthropic` to `LanguageModel.make` for every model id, so an optional key travels as a required, nullable
 * one. OpenCode Go: `@effect/ai-openai-compat` passes `toCodecOpenAI` (story 63), which also sends an optional key
 * as a required, nullable one. The others pass none and get the library's default. Keyed by provider: the codec is
 * the binding's, not the model's.
 */
export const providerCodecs: { readonly [K in Provider]: LanguageModel.CodecTransformer } = {
  bedrock: toCodecAnthropic,
  "opencode-go": toCodecOpenAI,
  typesafe: LanguageModel.defaultCodecTransformer,
  scripted: LanguageModel.defaultCodecTransformer,
};
