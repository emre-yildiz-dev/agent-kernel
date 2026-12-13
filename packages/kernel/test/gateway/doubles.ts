/**
 * Provider doubles for the gateway's tests (story 14), built with upstream's own `LanguageModel.make` and
 * `DecisionModel.make`, so they receive exactly the provider options a real provider would. Each records the model id
 * its slot was handed and every request.
 */
import type { CallLimits, ProviderLayer } from "@kernel/kernel/gateway/providers";
import { Deferred, Effect, Layer, Stream } from "effect";
import { AiError, DecisionModel, LanguageModel, type Response } from "effect/ai";

/** A language model's answer: the encoded response parts. It sees the limits its attempt's layer was built with. */
export type GenerateText = (
  options: LanguageModel.ProviderOptions,
  limits: CallLimits,
) => Effect.Effect<Array<Response.PartEncoded>, AiError.AiError>;

export type Decide = (
  options: DecisionModel.ProviderOptions,
) => Effect.Effect<DecisionModel.ProviderResponse, AiError.AiError>;

/** A stub reading as text, with provider-reported totals of 1,234 input and 567 output tokens. */
export const readingAnswer: GenerateText = () =>
  Effect.succeed([
    { type: "text", text: JSON.stringify({ topic: "books", size: 3 }) },
    { type: "finish", reason: "stop", usage: { inputTokens: { total: 1234 }, outputTokens: { total: 567 } } },
  ]);

const oneHot = (labels: ReadonlyArray<string>) =>
  Object.fromEntries(labels.map((label, index) => [label, index === 0 ? 1 : 0]));

/** Answers every decision: a probability of 0.9, a classify with its first label. */
export const answerAll: Decide = (options) =>
  Effect.succeed({
    answers: Object.fromEntries(
      Object.entries(options.decisions).map(([key, decision]): [string, DecisionModel.ProviderAnswer] => {
        switch (decision._tag) {
          case "Classify": {
            const labels = Object.keys(decision.criteria);
            return [key, { _tag: "Classify", label: labels[0] ?? "", probabilities: oneHot(labels) }];
          }
          default:
            return [key, { _tag: "Probability", probability: 0.9 }];
        }
      }),
    ),
    usage: { inputTokens: 10, outputTokens: 2 },
  });

/** A non-transient provider failure whose description holds `text`. */
export const providerFailure = (text: string): AiError.AiError =>
  AiError.make({
    module: "TestProvider",
    method: "generateText",
    reason: new AiError.InvalidRequestError({ description: `Malformed input request: ${text}` }),
  });

export interface Captured {
  readonly modelIds: Array<string>;
  /** The limits each built layer was handed, one per attempt. */
  readonly limits: Array<CallLimits>;
  readonly language: Array<LanguageModel.ProviderOptions>;
  readonly decision: Array<DecisionModel.ProviderOptions>;
}

/** A capturing provider slot over the given answers. */
export const capturingProvider = (
  answers: { readonly generateText?: GenerateText; readonly decide?: Decide } = {},
): { readonly slot: ProviderLayer<never>; readonly captured: Captured } => {
  const captured: Captured = { modelIds: [], limits: [], language: [], decision: [] };
  const generateText = answers.generateText ?? readingAnswer;
  const decide = answers.decide ?? answerAll;
  const slot: ProviderLayer<never> = (modelId, limits) => {
    captured.modelIds.push(modelId);
    captured.limits.push(limits);
    return Layer.mergeAll(
      Layer.effect(
        LanguageModel.LanguageModel,
        LanguageModel.make({
          generateText: (options) =>
            Effect.suspend(() => {
              captured.language.push(options);
              return generateText(options, limits);
            }),
          streamText: () => Stream.fail(providerFailure("no streaming")),
        }),
      ),
      Layer.effect(
        DecisionModel.DecisionModel,
        DecisionModel.make({
          supportsImages: true,
          decide: (options) =>
            Effect.suspend(() => {
              captured.decision.push(options);
              return decide(options);
            }),
        }),
      ),
    );
  };
  return { slot, captured };
};

/** Wraps a slot so that it records the model ids it is handed. */
export const recordingSlot = <R>(
  inner: ProviderLayer<R>,
): { readonly slot: ProviderLayer<R>; readonly modelIds: Array<string> } => {
  const modelIds: Array<string> = [];
  return {
    slot: (modelId, limits) => {
      modelIds.push(modelId);
      return inner(modelId, limits);
    },
    modelIds,
  };
};

/** An answer of `output` provider-reported output tokens and `input` input tokens, with a reading as text. */
export const answerWith =
  (usage: (limits: CallLimits) => { readonly input: number; readonly output: number }): GenerateText =>
  (_options, limits) => {
    const { input, output } = usage(limits);
    return Effect.succeed([
      { type: "text", text: JSON.stringify({ topic: "books", size: 3 }) },
      { type: "finish", reason: "stop", usage: { inputTokens: { total: input }, outputTokens: { total: output } } },
    ]);
  };

/** A transient provider failure: an internal provider error, which `failureOf` reads as `transient`. */
export const transientFailure = (): AiError.AiError =>
  AiError.make({
    module: "TestProvider",
    method: "generateText",
    reason: new AiError.InternalProviderError({ description: "Transient test failure" }),
  });

/** Fails transiently on the first `failures` calls, then answers with `then`. */
export const failingTimes = (failures: number, then: GenerateText = readingAnswer): GenerateText => {
  let calls = 0;
  return (options, limits) => {
    calls += 1;
    return calls <= failures ? Effect.fail(transientFailure()) : then(options, limits);
  };
};

/** Never answers; completes `entered` on entry, so a test knows the provider was reached. */
export const neverAnswers =
  (entered: Deferred.Deferred<void>): GenerateText =>
  () =>
    Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never));

/** A scoring double that never answers; completes `entered` on entry. */
export const decideNever =
  (entered: Deferred.Deferred<void>): Decide =>
  () =>
    Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never));
