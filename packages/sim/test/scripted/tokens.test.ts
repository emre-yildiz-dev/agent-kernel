import { describe, expect, it } from "@effect/vitest";
import { TokenCount } from "@kernel/domain/numbers";
import { estimateTokens } from "@kernel/sim/scripted/tokens";
import { Effect, Schema } from "effect";
import { DecisionModel, LanguageModel } from "effect/ai";
import { ImageCheck, imageA, keyPrompt, ReceiptDecision, STRONG, scripted } from "./fixtures.js";

const decodeTokenCount = Schema.decodeUnknownSync(TokenCount);

const scriptedCounts = (metadata: unknown) => {
  const { inputTokens, outputTokens } = (metadata as { scripted: { inputTokens: unknown; outputTokens: unknown } })
    .scripted;
  return { input: decodeTokenCount(inputTokens), output: decodeTokenCount(outputTokens) };
};

describe("estimated token counts (REQ-069)", () => {
  it("are ceil(UTF-8 bytes / 4), labelled estimated, source scripted", () => {
    expect(estimateTokens("")).toEqual({ value: 0, label: "estimated", source: "scripted" });
    expect(estimateTokens("abcde")).toEqual({ value: 2, label: "estimated", source: "scripted" });
    expect(estimateTokens("çç").value).toBe(1);
  });

  it.effect("differ for prompts of different byte length, in usage and in the finish part's metadata", () =>
    Effect.gen(function* () {
      const short = yield* LanguageModel.generateObject({ prompt: keyPrompt("R-0001"), schema: ReceiptDecision });
      const long = yield* LanguageModel.generateObject({
        prompt: keyPrompt("R-0001", `\n${"Note. ".repeat(40)}`),
        schema: ReceiptDecision,
      });
      expect(short.value).toEqual(long.value);
      const shortInput = short.usage.inputTokens.total ?? 0;
      const longInput = long.usage.inputTokens.total ?? 0;
      expect(shortInput).toBeGreaterThan(0);
      expect(longInput).toBeGreaterThan(shortInput);
      expect(short.usage.outputTokens.total).toBeGreaterThan(0);

      for (const response of [short, long]) {
        const finish = response.content.find((part) => part.type === "finish");
        const counts = scriptedCounts(finish?.metadata);
        expect(counts.input).toEqual({
          value: response.usage.inputTokens.total,
          label: "estimated",
          source: "scripted",
        });
        expect(counts.output).toEqual({
          value: response.usage.outputTokens.total,
          label: "estimated",
          source: "scripted",
        });
      }
    }).pipe(Effect.provide(scripted(STRONG))),
  );

  it.effect("are carried by a scoring call's usage and metadata", () =>
    Effect.gen(function* () {
      const response = yield* DecisionModel.decide(ImageCheck, {
        input: { photo: { mediaType: "image/jpeg", data: imageA } },
      });
      const counts = scriptedCounts(response.metadata);
      expect(counts.input.value).toBe(response.usage.inputTokens);
      expect(counts.output.value).toBe(response.usage.outputTokens);
      expect(counts.input.label).toBe("estimated");
      expect(counts.output.source).toBe("scripted");
    }).pipe(Effect.provide(scripted(STRONG))),
  );
});
