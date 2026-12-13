/**
 * The budget's pure parts (story 15): the limit read from an input, the prompt estimate and its input cost (REQ-091),
 * the output cap (REQ-090), the backoff (REQ-094), and the timeout literal (REQ-093).
 */
import { describe, expect, it } from "@effect/vitest";
import { PriceListVersionId } from "@kernel/domain/ids";
import {
  backoffOf,
  estimatedInputCost,
  limitOf,
  outputCapOf,
  promptSizeOf,
  promptTokensOf,
  tokensOfSize,
} from "@kernel/kernel/gateway/budget";
import { failureOfCause } from "@kernel/kernel/gateway/meter";
import type { PriceList } from "@kernel/kernel/gateway/priceList";
import { Cause, Duration } from "effect";
import { AiError } from "effect/ai";

const priced = { provider: "bedrock", modelId: "test-model" } as const;
const free = { provider: "bedrock", modelId: "test-free-model" } as const;
const unpriced = { provider: "bedrock", modelId: "test-unpriced-model" } as const;
const capped = { provider: "bedrock", modelId: "test-capped-model" } as const;

const list: PriceList = {
  priceListVersionId: PriceListVersionId.make("01937a00-0000-7000-8000-0000000000c1"),
  prices: [
    { ...priced, inputMicroUsdPerMillion: 3_000_000, outputMicroUsdPerMillion: 15_000_000, maxOutputTokens: 64_000 },
    { ...free, inputMicroUsdPerMillion: 0, outputMicroUsdPerMillion: 0, maxOutputTokens: 4_096 },
    { ...capped, inputMicroUsdPerMillion: 3_000_000, outputMicroUsdPerMillion: 15_000_000, maxOutputTokens: 8_192 },
  ],
};

describe("limitOf", () => {
  it("reads budgetLimit from an input that carries other keys", () => {
    expect(limitOf({ jobId: "j", budgetLimit: 50_000 })).toBe(50_000);
    expect(limitOf({ budgetLimit: 0 })).toBe(0);
  });

  it("is undefined when the input carries no valid budgetLimit", () => {
    expect(limitOf({ jobId: "j" })).toBeUndefined();
    expect(limitOf({ budgetLimit: -1 })).toBeUndefined();
    expect(limitOf({ budgetLimit: 1.5 })).toBeUndefined();
    expect(limitOf(undefined)).toBeUndefined();
  });
});

describe("promptTokensOf", () => {
  const prompt = [
    { role: "system" as const, content: "abcd" },
    {
      role: "user" as const,
      content: [
        { type: "text" as const, text: "abcdé" },
        { type: "file" as const, mediaType: "image/png", data: new Uint8Array(4_000) },
      ],
    },
  ];

  it("REQ-091: counts ceil(UTF-8 bytes of system and text parts / 4), the image bytes not at all", () => {
    // 4 + 6 bytes ("é" is two) = 10 bytes → 3 tokens; the 4,000 image bytes are not counted, the image is.
    expect(promptSizeOf(prompt)).toEqual({ textBytes: 10, files: 1 });
    expect(promptTokensOf(prompt, 0)).toEqual({ value: 3, label: "estimated" });
    expect(promptTokensOf(prompt, 3_300)).toEqual({ value: 3_303, label: "estimated" });
  });

  it("takes a plain string prompt", () => {
    expect(promptTokensOf("abcdefgh", 3_300)).toEqual({ value: 2, label: "estimated" });
    expect(promptTokensOf("", 3_300)).toEqual({ value: 0, label: "estimated" });
  });

  it("REQ-489: 400 text bytes plus 3,300 per image: 3,400 with one image, 6,700 with two", () => {
    const image = { type: "file" as const, mediaType: "image/png", data: new Uint8Array(8) };
    const text = { type: "text" as const, text: "a".repeat(400) };
    const one = [{ role: "user" as const, content: [text, image] }];
    const two = [{ role: "user" as const, content: [text, image, image] }];
    expect(promptTokensOf(one, 3_300)).toEqual({ value: 3_400, label: "estimated" });
    expect(promptTokensOf(two, 3_300)).toEqual({ value: 6_700, label: "estimated" });
    expect(tokensOfSize({ textBytes: 401, files: 2 }, 3_300)).toEqual({ value: 6_701, label: "estimated" });
  });
});

describe("estimatedInputCost", () => {
  it("REQ-091: rounds tokens x input price up to whole micro-USD", () => {
    expect(estimatedInputCost(priced, 1_000, list)).toBe(3_000);
    expect(estimatedInputCost(priced, 1, list)).toBe(3);
    expect(estimatedInputCost(priced, 0, list)).toBe(0);
  });

  it("is undefined for an unpriced reference", () => {
    expect(estimatedInputCost(unpriced, 1_000, list)).toBeUndefined();
  });

  it("refusal arithmetic: a prompt is refused when its estimate exceeds the limit", () => {
    const limit = 3_000;
    expect((estimatedInputCost(priced, 1_000, list) ?? 0) > limit).toBe(false);
    expect((estimatedInputCost(priced, 1_001, list) ?? 0) > limit).toBe(true);
  });
});

describe("outputCapOf", () => {
  it("REQ-090: 50,000 micro-USD at 15,000,000 per million buys 3,333 output tokens", () => {
    expect(outputCapOf(50_000, priced, list)).toBe(3_333);
  });

  it("REQ-090: after a non-zero spend, the remainder buys the cap", () => {
    // 50,000 - 12,207 = 37,793 → floor(37,793 / 15) = 2,519.
    expect(outputCapOf(50_000 - 12_207, priced, list)).toBe(2_519);
  });

  it("is 0 when nothing remains, and never negative", () => {
    expect(outputCapOf(0, priced, list)).toBe(0);
    expect(outputCapOf(-5, priced, list)).toBe(0);
    expect(outputCapOf(14, priced, list)).toBe(0);
    expect(outputCapOf(15, priced, list)).toBe(1);
  });

  it("is undefined for an unpriced reference; the model's maximum for a zero output price", () => {
    expect(outputCapOf(50_000, unpriced, list)).toBeUndefined();
    expect(outputCapOf(50_000, free, list)).toBe(4_096);
  });

  it("REQ-514: the provider is handed the smaller of the bought cap and the model's maximum", () => {
    // 300,000 micro-USD at 15,000,000 per million buys 20,000 tokens: above the maximum of 8,192.
    expect(outputCapOf(300_000, capped, list)).toBe(8_192);
    // 30,000 micro-USD buys 2,000 tokens: below it.
    expect(outputCapOf(30_000, capped, list)).toBe(2_000);
  });

  it("AD-8 overshoot: a call answering the cap costs at most the limit plus its input cost", () => {
    const limit = 50_000;
    const cap = outputCapOf(limit, priced, list) ?? 0;
    const outputCost = Math.ceil((cap * 15_000_000) / 1_000_000);
    expect(outputCost).toBeLessThanOrEqual(limit);
  });
});

describe("backoffOf", () => {
  it("REQ-094: doubles from one second", () => {
    expect([0, 1, 2].map((attempt) => Duration.toMillis(backoffOf(attempt)))).toEqual([1_000, 2_000, 4_000]);
  });
});

describe("failureOfCause", () => {
  it("REQ-093: a timeout is `timeout`; a transient AiError `transient`; anything else `provider`", () => {
    expect(failureOfCause(Cause.fail(new Cause.TimeoutError()))).toBe("timeout");
    const transient = AiError.make({
      module: "Test",
      method: "generateText",
      reason: new AiError.InternalProviderError({ description: "busy" }),
    });
    expect(failureOfCause(Cause.fail(transient))).toBe("transient");
    expect(failureOfCause(Cause.die(new Error("boom")))).toBe("provider");
  });
});
