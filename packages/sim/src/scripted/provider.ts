/**
 * The scripted provider (story 9). It is built through Effect's own provider hooks, `LanguageModel.make` and
 * `DecisionModel.make`, so it receives exactly the request a real provider would: the hooks read nothing but the
 * provider options. It answers from the `RightAnswers` table, deterministically for a given model id, step and
 * receipt; only the attempt counter of a transient error case changes between calls.
 *
 * - The step of a structured output is its object name, mapped through `Readers.steps`; of a decision, its key.
 * - The row: by the SHA-256 of the first file part or image when the request has one, else by the key reader.
 * - The shared identities answer by rule and read no row: the distiller (`DistillerProposal`) answers ONE statement,
 *   the originals' texts joined in the order given with a single space, citing every original's id in that order
 *   (REQ-558), and no text when the prompt holds no original; planning (`PlannedQuery`) gives a fixed query per keyword, read in the LAST user message only (the
 *   question's own message, story 69), and `NoQuery` when that message names no export; interpreting
 *   (`Interpretation`) a fixed text.
 * - A scripted case on the step wins over the model id's error profile.
 * - A row marked unclear on a step (story 108) adds its ruling as `precedent` to that step's object answer when the
 *   prompt holds no example turn (no assistant message): every teacher call, never a version with examples.
 * - Token counts are estimates (`tokens.ts`). `Response.Usage` carries the plain totals; the labelled counts travel in
 *   the finish part's `metadata.scripted` and in `DecideResponse.metadata.scripted`.
 */
import type { TokenCount } from "@kernel/domain/numbers";
import { DistillerProposal, Interpretation } from "@kernel/domain/proposals";
import { PlannedQuery } from "@kernel/domain/query";
import { Effect, Layer, Option, Result, type Schema, SchemaAST, Stream } from "effect";
import { AiError, type Decision, DecisionModel, LanguageModel, Model, type Prompt, type Response } from "effect/ai";
import { Digest } from "effect/crypto";
import { Base64 } from "effect/encoding";
import { isWrongFor, type ParsedModelId, parseModelId } from "./errorProfile.js";
import { fixedInterpretation, plannedQueryOf } from "./questions.js";
import { type RightAnswerRow, RightAnswers, type RightAnswersShape } from "./rightAnswers.js";
import { estimateTokens } from "./tokens.js";

/** The provider name of the scripted provider, as in `ModelReference.provider`. */
export const providerName = "scripted";

const DISTILLER = SchemaAST.resolveIdentifier(DistillerProposal.ast);
const PLANNING = SchemaAST.resolveIdentifier(PlannedQuery.ast);
const INTERPRETING = SchemaAST.resolveIdentifier(Interpretation.ast);

/** Text that is not JSON, so it fails every output Schema. */
const MALFORMED_TEXT = "{ scripted: malformed output";

type Method = "generateText" | "streamText" | "decide";

const moduleOf = (method: Method) => (method === "decide" ? "DecisionModel" : "LanguageModel");

const invalidRequest = (method: Method, description: string): AiError.AiError =>
  AiError.make({ module: moduleOf(method), method, reason: new AiError.InvalidRequestError({ description }) });

const transientFailure = (method: Method): AiError.AiError =>
  AiError.make({
    module: moduleOf(method),
    method,
    reason: new AiError.InternalProviderError({ description: "Scripted transient error" }),
  });

/** What a step answers. `usage` is false when the case drops the token totals. */
type Resolved =
  | { readonly _tag: "Answer"; readonly value: Schema.Json; readonly usage: boolean }
  | { readonly _tag: "NoAnswer" }
  | { readonly _tag: "Malformed" };

interface Call {
  readonly table: RightAnswersShape;
  readonly modelId: string;
  readonly parsed: ParsedModelId;
  readonly method: Method;
  readonly requestText: string;
}

const parse = (modelId: string, method: Method): Effect.Effect<ParsedModelId, AiError.AiError> =>
  Option.match(parseModelId(modelId), {
    onNone: () => Effect.fail(invalidRequest(method, "The scripted model id does not parse")),
    onSome: Effect.succeed,
  });

const stored = (
  call: Call,
  row: RightAnswerRow,
  step: string,
  usage: boolean,
  profile: boolean,
): Effect.Effect<Resolved, AiError.AiError> => {
  const answer = row.answers[step];
  if (answer === undefined) return Effect.fail(invalidRequest(call.method, `No answer is stored for step "${step}"`));
  const wrong = profile && isWrongFor(call.parsed, call.modelId, step, row) && answer.wrong !== undefined;
  return Effect.succeed({ _tag: "Answer", value: wrong ? (answer.wrong ?? answer.right) : answer.right, usage });
};

/**
 * The answer of one step: the scripted case if the step has one, else the stored answer under the error profile. A
 * case that falls back to the stored answer gives the right one: the case wins over the profile.
 */
const resolve = Effect.fnUntraced(function* (call: Call, row: RightAnswerRow, step: string) {
  const scripted = row.cases?.[step];
  if (scripted === undefined) return yield* stored(call, row, step, true, true);
  switch (scripted._tag) {
    case "MissingUsage":
      return yield* stored(call, row, step, false, false);
    case "NoAnswer":
      return { _tag: "NoAnswer" } as const;
    case "MalformedOutput":
      return { _tag: "Malformed" } as const;
    case "UnclearClause":
      return { _tag: "Answer", value: scripted.answer, usage: true } as const;
    case "PrecedentDependent":
      return call.requestText.includes(scripted.marker)
        ? ({ _tag: "Answer", value: scripted.answer, usage: true } as const)
        : yield* stored(call, row, step, true, false);
    case "TransientError": {
      const attempt = yield* call.table.attempt(`${call.modelId}|${step}|${row.receiptNumber}`);
      if (attempt <= scripted.failures) return yield* Effect.fail(transientFailure(call.method));
      return yield* stored(call, row, step, true, false);
    }
  }
});

/** The SHA-256 of an image's bytes, as lower-case hex. A URL is refused: the gateway sends bytes only (AD-22). */
const fingerprint = (
  digest: Digest.Digest["Service"],
  data: string | Uint8Array | URL,
  method: Method,
): Effect.Effect<string, AiError.AiError> => {
  if (data instanceof URL) return Effect.fail(invalidRequest(method, "The scripted provider takes no URL"));
  if (typeof data !== "string") return digest.digestHex(Digest.sha256, data);
  const bytes = Base64.decode(data);
  return Result.isSuccess(bytes)
    ? digest.digestHex(Digest.sha256, bytes.success)
    : Effect.fail(invalidRequest(method, "The image data is not base64"));
};

/** The row of a request: by image when it carries one, else by the key reader. */
const findRow = Effect.fnUntraced(function* (
  call: Call,
  digest: Digest.Digest["Service"],
  image: string | Uint8Array | URL | undefined,
) {
  let row: Option.Option<RightAnswerRow>;
  if (image !== undefined) {
    row = yield* call.table.byImage(yield* fingerprint(digest, image, call.method));
  } else {
    const key = call.table.readers.key(call.requestText);
    if (key === undefined)
      return yield* Effect.fail(invalidRequest(call.method, "The request has no image and no key"));
    row = yield* call.table.byKey(key);
  }
  if (Option.isNone(row)) return yield* Effect.fail(invalidRequest(call.method, "No right answer matches the request"));
  return row.value;
});

/** The request text (system content and text parts) and the first file part of a prompt. */
const readPrompt = (prompt: Prompt.Prompt): { readonly text: string; readonly file: Prompt.FilePart | undefined } => {
  const texts: Array<string> = [];
  let file: Prompt.FilePart | undefined;
  for (const message of prompt.content) {
    if (message.role === "system") {
      texts.push(message.content);
    } else if (message.role === "user" || message.role === "assistant") {
      for (const part of message.content) {
        if (part.type === "text") texts.push(part.text);
        else if (part.type === "file") file ??= part;
      }
    }
  }
  return { text: texts.join("\n"), file };
};

/**
 * The text of the prompt's last user message (story 69): where the planning prompt puts the question's text alone,
 * apart from the instructions and the catalogue.
 */
export const lastUserText = (prompt: Prompt.Prompt): string => {
  const last = [...prompt.content].reverse().find((message) => message.role === "user");
  if (last === undefined || last.role !== "user") return "";
  return last.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
};

/** Whether the prompt holds an example turn: an assistant message. A teacher prompt never does (REQ-065). */
const hasExampleTurns = (prompt: Prompt.Prompt): boolean =>
  prompt.content.some((message) => message.role === "assistant");

const isPlainObject = (value: Schema.Json): value is { readonly [key: string]: Schema.Json } =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Story 108 (REQ-651, REQ-653): the answer of a row marked unclear on `step`, when the prompt holds no example turn,
 * with the row's ruling as `precedent`. Every other answer, and an answer that already holds a `precedent` (a scripted
 * case), is returned as it is.
 */
const withRuling = (row: RightAnswerRow, step: string, prompt: Prompt.Prompt, value: Schema.Json): Schema.Json => {
  const unclear = row.unclear;
  if (unclear === undefined || unclear.step !== step || hasExampleTurns(prompt)) return value;
  if (!isPlainObject(value) || Object.hasOwn(value, "precedent")) return value;
  return { ...value, precedent: { policyRef: unclear.precedent.policyRef, ruling: unclear.precedent.ruling } };
};

/** The labelled counts as provider metadata. */
const scriptedMetadata = (input: TokenCount, output: TokenCount) => ({
  scripted: { inputTokens: { ...input }, outputTokens: { ...output } },
});

/** A structured-output response: the text part, if any, and the finish part. */
const textResponse = (requestText: string, text: string | undefined, usage: boolean): Array<Response.PartEncoded> => {
  const input = estimateTokens(requestText);
  const output = estimateTokens(text ?? "");
  const finish: Response.FinishPartEncoded = usage
    ? {
        type: "finish",
        reason: "stop",
        usage: { inputTokens: { total: input.value }, outputTokens: { total: output.value } },
        metadata: scriptedMetadata(input, output),
      }
    : { type: "finish", reason: "stop", usage: { inputTokens: {}, outputTokens: {} } };
  return text === undefined ? [finish] : [{ type: "text", text }, finish];
};

/**
 * The `generateText` hook of the scripted `LanguageModel`. Its only input is the provider options. Exported so that
 * a test can wrap it in a capturing provider.
 */
export const generateTextHook = Effect.fnUntraced(function* (modelId: string) {
  const table = yield* RightAnswers;
  const digest = yield* Digest.Digest;
  return Effect.fnUntraced(function* (
    options: LanguageModel.ProviderOptions,
  ): Effect.fn.Return<Array<Response.PartEncoded>, AiError.AiError> {
    const method = "generateText";
    if (options.tools.length > 0)
      return yield* Effect.fail(invalidRequest(method, "The scripted provider takes no tools"));
    if (options.responseFormat.type !== "json") {
      return yield* Effect.fail(invalidRequest(method, "The scripted provider answers structured output only"));
    }
    const parsed = yield* parse(modelId, method);
    const { text: requestText, file } = readPrompt(options.prompt);
    const name = options.responseFormat.objectName;
    const answer = (value: Schema.Json | undefined) =>
      textResponse(requestText, value === undefined ? undefined : JSON.stringify(value), true);

    if (name === DISTILLER) {
      const originals = table.readers.originals(requestText);
      return answer(
        originals.length === 0
          ? undefined
          : {
              statements: [
                {
                  text: originals.map((original) => original.text).join(" "),
                  sourceIds: originals.map((original) => original.id),
                },
              ],
            },
      );
    }
    if (name === PLANNING) {
      return answer(plannedQueryOf(table.readers.question(lastUserText(options.prompt))));
    }
    if (name === INTERPRETING) return answer(fixedInterpretation);

    const call: Call = { table, modelId, parsed, method, requestText };
    const row = yield* findRow(call, digest, file?.data);
    const step = table.readers.steps?.[name] ?? name;
    const resolved = yield* resolve(call, row, step);
    switch (resolved._tag) {
      case "Answer": {
        const value = withRuling(row, step, options.prompt, resolved.value);
        return textResponse(requestText, JSON.stringify(value), resolved.usage);
      }
      case "NoAnswer":
        return textResponse(requestText, undefined, true);
      case "Malformed":
        return textResponse(requestText, MALFORMED_TEXT, true);
    }
  });
});

type ScoredDecision = Exclude<Decision.Any, Decision.Locate>;

const oneHot = (labels: ReadonlyArray<string>, chosen: string): Record<string, number> =>
  Object.fromEntries(labels.map((label) => [label, label === chosen ? 1 : 0]));

/** A stored answer in the provider's form: a probability is a number, a label a string, a rating a number. */
const toProviderAnswer = (decision: ScoredDecision, value: Schema.Json): DecisionModel.ProviderAnswer => {
  switch (decision._tag) {
    case "Probability":
      return { _tag: "Probability", probability: typeof value === "number" ? value : -1 };
    case "Classify": {
      const label = typeof value === "string" ? value : "";
      return { _tag: "Classify", label, probabilities: oneHot(Object.keys(decision.criteria), label) };
    }
    case "Rate": {
      const levels = decision.criteria.map((level) => level.label);
      const rating = typeof value === "number" ? value : -1;
      const nearest = levels[Math.min(levels.length - 1, Math.max(0, Math.round(rating)))] ?? "";
      return { _tag: "Rate", rating, probabilities: oneHot(levels, nearest) };
    }
  }
};

/** An answer out of range for its decision. */
const malformedAnswer = (decision: ScoredDecision): DecisionModel.ProviderAnswer => {
  switch (decision._tag) {
    case "Probability":
      return { _tag: "Probability", probability: 2 };
    case "Classify":
      return { _tag: "Classify", label: "", probabilities: {} };
    case "Rate":
      return { _tag: "Rate", rating: -1, probabilities: {} };
  }
};

/**
 * The `decide` hook of the scripted `DecisionModel`. Its only input is the provider options; the request text is
 * the JSON of `state`. Exported so that a test can wrap it.
 */
export const decideHook = Effect.fnUntraced(function* (modelId: string) {
  const table = yield* RightAnswers;
  const digest = yield* Digest.Digest;
  return Effect.fnUntraced(function* (
    options: DecisionModel.ProviderOptions<ScoredDecision>,
  ): Effect.fn.Return<DecisionModel.ProviderResponse, AiError.AiError> {
    const method = "decide";
    const parsed = yield* parse(modelId, method);
    const requestText = JSON.stringify(options.state);
    const call: Call = { table, modelId, parsed, method, requestText };
    const row = yield* findRow(call, digest, options.images?.[0]?.image.data);
    const answers: Record<string, DecisionModel.ProviderAnswer> = {};
    let usage = true;
    for (const [key, decision] of Object.entries(options.decisions)) {
      const resolved = yield* resolve(call, row, key);
      switch (resolved._tag) {
        case "Answer":
          answers[key] = toProviderAnswer(decision, resolved.value);
          usage &&= resolved.usage;
          break;
        case "NoAnswer":
          break;
        case "Malformed":
          answers[key] = malformedAnswer(decision);
          break;
      }
    }
    if (!usage) return { answers, usage: { inputTokens: undefined, outputTokens: undefined } };
    const input = estimateTokens(requestText);
    const output = estimateTokens(JSON.stringify(answers));
    return {
      answers,
      usage: { inputTokens: input.value, outputTokens: output.value },
      metadata: scriptedMetadata(input, output),
    };
  });
});

/** The scripted `LanguageModel` for a model id. It does not stream. */
export const languageModel = Effect.fnUntraced(function* (modelId: string) {
  const generateText = yield* generateTextHook(modelId);
  return yield* LanguageModel.make({
    generateText,
    streamText: () => Stream.fail(invalidRequest("streamText", "The scripted provider does not stream")),
  });
});

/** The scripted `DecisionModel` for a model id. It accepts images. */
export const decisionModel = Effect.fnUntraced(function* (modelId: string) {
  const decide = yield* decideHook(modelId);
  return yield* DecisionModel.make({ supportsImages: true, decide });
});

/** Both scripted services for a model id, reading the `RightAnswers` table. */
export const layer = (
  modelId: string,
): Layer.Layer<LanguageModel.LanguageModel | DecisionModel.DecisionModel, never, RightAnswers> =>
  Layer.mergeAll(
    Layer.effect(LanguageModel.LanguageModel, languageModel(modelId)),
    Layer.effect(DecisionModel.DecisionModel, decisionModel(modelId)),
  ).pipe(Layer.provide(Digest.layerWebCrypto));

/** The scripted provider as an `effect/ai` `Model`: provider `scripted`, the given model id. */
export const model = (modelId: string) => Model.make(providerName, modelId, layer(modelId));
