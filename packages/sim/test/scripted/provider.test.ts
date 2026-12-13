import { describe, expect, it } from "@effect/vitest";
import { generateTextHook } from "@kernel/sim/scripted/provider";
import { Effect, Layer, Stream } from "effect";
import { AiError, DecisionModel, LanguageModel, type Response } from "effect/ai";
import { Digest } from "effect/crypto";
import {
  ImageCheck,
  imageA,
  imageB,
  imagePrompt,
  keyPrompt,
  ReceiptDecision,
  ReceiptFields,
  rowA,
  rowB,
  STRONG,
  scripted,
  table,
} from "./fixtures.js";

describe("the scripted provider finds its answer (REQ-066, REQ-067)", () => {
  it.effect("an image call answers the step of the row whose image has the file part's SHA-256", () =>
    Effect.gen(function* () {
      const a = yield* LanguageModel.generateObject({ prompt: imagePrompt(imageA), schema: ReceiptFields });
      const b = yield* LanguageModel.generateObject({ prompt: imagePrompt(imageB), schema: ReceiptFields });
      expect(a.value).toEqual(rowA.answers.extract?.right);
      expect(b.value).toEqual(rowB.answers.extract?.right);
    }).pipe(Effect.provide(scripted(STRONG))),
  );

  it.effect("an image with no row fails with InvalidRequestError", () =>
    Effect.gen(function* () {
      const error = yield* LanguageModel.generateObject({
        prompt: imagePrompt(new Uint8Array([1, 2, 3])),
        schema: ReceiptFields,
      }).pipe(Effect.flip);
      expect(AiError.isAiError(error)).toBe(true);
      expect(error.reason._tag).toBe("InvalidRequestError");
    }).pipe(Effect.provide(scripted(STRONG))),
  );

  it.effect("a base64 file part finds the same row as its bytes", () =>
    Effect.gen(function* () {
      const base64 = Buffer.from(imageA).toString("base64");
      const { value } = yield* LanguageModel.generateObject({
        prompt: [{ role: "user", content: [{ type: "file", mediaType: "image/jpeg", data: base64 }] }],
        schema: ReceiptFields,
      });
      expect(value).toEqual(rowA.answers.extract?.right);
    }).pipe(Effect.provide(scripted(STRONG))),
  );

  it.effect("a URL file part is refused", () =>
    Effect.gen(function* () {
      const error = yield* LanguageModel.generateObject({
        prompt: [
          {
            role: "user",
            content: [{ type: "file", mediaType: "image/jpeg", data: new URL("https://example.com/a.jpg") }],
          },
        ],
        schema: ReceiptFields,
      }).pipe(Effect.flip);
      expect(error.reason._tag).toBe("InvalidRequestError");
    }).pipe(Effect.provide(scripted(STRONG))),
  );

  it.effect("a scoring call with an image answers each decision key from the row (REQ-066b)", () =>
    Effect.gen(function* () {
      const { answers } = yield* DecisionModel.decide(ImageCheck, {
        input: { photo: { mediaType: "image/jpeg", data: imageA } },
      });
      expect(answers.legible.probability).toBe(rowA.answers.legible?.right);
      expect(answers.category.label).toBe(rowA.answers.category?.right);
      expect({ ...answers.category.probabilities }).toEqual({ meals: 1, travel: 0 });
    }).pipe(Effect.provide(scripted(STRONG))),
  );

  it.effect("a decision call without an image finds the row by the key reader (REQ-067)", () =>
    Effect.gen(function* () {
      const { value } = yield* LanguageModel.generateObject({ prompt: keyPrompt("R-0001"), schema: ReceiptDecision });
      expect(value).toEqual(rowA.answers.decide?.right);
    }).pipe(Effect.provide(scripted(STRONG))),
  );

  it.effect("a request with no image and no key fails with InvalidRequestError", () =>
    Effect.gen(function* () {
      const error = yield* LanguageModel.generateObject({ prompt: "No receipt here", schema: ReceiptDecision }).pipe(
        Effect.flip,
      );
      expect(error.reason._tag).toBe("InvalidRequestError");
    }).pipe(Effect.provide(scripted(STRONG))),
  );

  it.effect("a call with text output only is refused, and streaming fails", () =>
    Effect.gen(function* () {
      const text = yield* LanguageModel.generateText({ prompt: keyPrompt("R-0001") }).pipe(Effect.flip);
      expect(text.reason._tag).toBe("InvalidRequestError");
      const stream = yield* LanguageModel.streamText({ prompt: keyPrompt("R-0001") }).pipe(
        Stream.runDrain,
        Effect.flip,
      );
      expect(stream.reason._tag).toBe("InvalidRequestError");
    }).pipe(Effect.provide(scripted(STRONG))),
  );
});

describe("the scripted provider receives the request a real provider would (REQ-259)", () => {
  it.effect("a capturing stub and the scripted hook see equal provider options", () =>
    Effect.gen(function* () {
      const stubCalls: Array<LanguageModel.ProviderOptions> = [];
      const scriptedCalls: Array<LanguageModel.ProviderOptions> = [];
      const right = JSON.stringify(rowA.answers.extract?.right);
      const finish: Response.FinishPartEncoded = {
        type: "finish",
        reason: "stop",
        usage: { inputTokens: {}, outputTokens: {} },
      };
      const stub = yield* LanguageModel.make({
        generateText: (options) => {
          stubCalls.push(options);
          return Effect.succeed([{ type: "text", text: right }, finish]);
        },
        streamText: () => Stream.empty,
      });
      const hook = yield* generateTextHook(STRONG);
      const wrapped = yield* LanguageModel.make({
        generateText: (options) => {
          scriptedCalls.push(options);
          return hook(options);
        },
        streamText: () => Stream.empty,
      });

      const call = LanguageModel.generateObject({ prompt: imagePrompt(imageA), schema: ReceiptFields });
      const viaStub = yield* Effect.provideService(call, LanguageModel.LanguageModel, stub);
      const viaScripted = yield* Effect.provideService(call, LanguageModel.LanguageModel, wrapped);

      expect(stubCalls).toHaveLength(1);
      expect(scriptedCalls).toHaveLength(1);
      const [seen, sent] = [stubCalls[0], scriptedCalls[0]];
      expect(sent?.prompt).toEqual(seen?.prompt);
      expect(sent?.responseFormat).toEqual(seen?.responseFormat);
      expect(sent?.tools).toEqual(seen?.tools);
      expect(sent?.tools).toEqual([]);
      expect(sent?.toolChoice).toEqual(seen?.toolChoice);
      expect(sent?.toolChoice).toBe("none");
      expect(viaScripted.value).toEqual(viaStub.value);
    }).pipe(Effect.provide(Layer.mergeAll(table(), Digest.layerWebCrypto))),
  );
});
