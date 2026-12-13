/**
 * The gateway's pure parts (story 14): conversion (REQ-097), the meter (REQ-089, INV-9) and model resolution
 * (REQ-095, AD-10).
 */
import { describe, expect, it } from "@effect/vitest";
import { PriceListVersionId } from "@kernel/domain/ids";
import { identityNameOf, modelFor } from "@kernel/kernel/gateway/Gateway";
import { failureOf, isMalformedOutput, usageOf } from "@kernel/kernel/gateway/meter";
import { convert, type PriceList } from "@kernel/kernel/gateway/priceList";
import { stubBundleVersion, stubModels, stubPack } from "@kernel/test-utils/stubPack";
import { AiError } from "effect/ai";

const versionId = PriceListVersionId.make("01937a00-0000-7000-8000-0000000000a1");
const list: PriceList = {
  priceListVersionId: versionId,
  prices: [
    {
      provider: "bedrock",
      modelId: "test-model",
      inputMicroUsdPerMillion: 3_000_000,
      outputMicroUsdPerMillion: 15_000_000,
      maxOutputTokens: 1_000_000,
    },
  ],
};

describe("convert", () => {
  it("REQ-097: rounds up the integer micro-USD and names the price-list version", () => {
    expect(convert({ provider: "bedrock", modelId: "test-model" }, 1234, 567, list)).toEqual({
      microUsd: 12207,
      label: "converted",
      priceListVersionId: versionId,
    });
  });

  it("is exact when the product divides evenly, and zero for zero tokens", () => {
    expect(convert({ provider: "bedrock", modelId: "test-model" }, 1_000_000, 0, list)?.microUsd).toBe(3_000_000);
    expect(convert({ provider: "bedrock", modelId: "test-model" }, 0, 0, list)?.microUsd).toBe(0);
    expect(convert({ provider: "bedrock", modelId: "test-model" }, 1, 0, list)?.microUsd).toBe(3);
  });

  it("has no cost for a reference without a price, even on the same model id under another provider", () => {
    expect(convert({ provider: "bedrock", modelId: "other" }, 10, 10, list)).toBeUndefined();
    expect(convert({ provider: "scripted", modelId: "test-model" }, 10, 10, list)).toBeUndefined();
  });

  it("stays exact past 2^53 intermediate products", () => {
    const big: PriceList = {
      priceListVersionId: versionId,
      prices: [
        {
          provider: "bedrock",
          modelId: "m",
          inputMicroUsdPerMillion: 99_999_999,
          outputMicroUsdPerMillion: 0,
          maxOutputTokens: 1_000_000,
        },
      ],
    };
    // 123,456,789,012 x 99,999,999 = 12,345,678,777,743,210,988 > 2^53; / 1e6, rounded up.
    expect(convert({ provider: "bedrock", modelId: "m" }, 123_456_789_012, 0, big)?.microUsd).toBe(12_345_678_777_744);
  });
});

describe("usageOf", () => {
  it("labels provider totals reported, from source provider", () => {
    expect(usageOf({ inputTokens: 12, outputTokens: 3 }, {})).toEqual({
      inputTokens: { value: 12, label: "reported", source: "provider" },
      outputTokens: { value: 3, label: "reported", source: "provider" },
      providerReported: true,
    });
  });

  it("takes the scripted provider's labelled counts from metadata.scripted", () => {
    const scripted = {
      scripted: {
        inputTokens: { value: 7, label: "estimated", source: "scripted" },
        outputTokens: { value: 2, label: "estimated", source: "scripted" },
      },
    };
    expect(usageOf({ inputTokens: 7, outputTokens: 2 }, scripted)).toEqual({
      inputTokens: { value: 7, label: "estimated", source: "scripted" },
      outputTokens: { value: 2, label: "estimated", source: "scripted" },
      providerReported: true,
    });
  });

  it("REQ-089: no totals is not provider-reported, with no counts", () => {
    expect(usageOf({}, {})).toEqual({ providerReported: false });
    expect(usageOf({ inputTokens: undefined, outputTokens: undefined }, undefined)).toEqual({
      providerReported: false,
    });
  });

  it("keeps the one count a provider reported, and drops a count that is no non-negative integer", () => {
    expect(usageOf({ inputTokens: 5 }, {})).toEqual({
      inputTokens: { value: 5, label: "reported", source: "provider" },
      providerReported: true,
    });
    expect(usageOf({ inputTokens: -1, outputTokens: 2.5 }, {})).toEqual({ providerReported: false });
  });
});

describe("failureOf", () => {
  const error = (reason: AiError.AiErrorReason) => AiError.make({ module: "M", method: "m", reason });

  it("is transient for a rate limit, an internal provider error or a network error, provider otherwise", () => {
    expect(failureOf(error(new AiError.RateLimitError({})))).toBe("transient");
    expect(failureOf(error(new AiError.InternalProviderError({ description: "x" })))).toBe("transient");
    expect(
      failureOf(
        error(new AiError.NetworkError({ reason: "TransportError", method: "POST", url: "https://provider.test" })),
      ),
    ).toBe("transient");
    expect(
      failureOf(
        error(new AiError.NetworkError({ reason: "InvalidUrlError", method: "POST", url: "https://provider.test" })),
      ),
    ).toBe("provider");
    expect(failureOf(error(new AiError.InvalidRequestError({ description: "x" })))).toBe("provider");
  });

  it("tells a malformed answer from a failure", () => {
    expect(isMalformedOutput(error(new AiError.StructuredOutputError({ description: "x", responseText: "" })))).toBe(
      true,
    );
    expect(isMalformedOutput(error(new AiError.InvalidOutputError({ description: "x" })))).toBe(true);
    expect(isMalformedOutput(error(new AiError.InvalidRequestError({ description: "x" })))).toBe(false);
  });
});

describe("modelFor", () => {
  const bundleModel = stubBundleVersion.bundle.model;

  it("REQ-095: student from the bundle version, teacher, analyst and scoring from settings", () => {
    expect(modelFor({ scoring: false, identity: "reader", level: "student", bundleModel }, stubModels)).toEqual(
      bundleModel,
    );
    expect(modelFor({ scoring: false, identity: "reader", level: "teacher", bundleModel }, stubModels)).toEqual(
      stubModels.teacher,
    );
    expect(modelFor({ scoring: false, identity: "analyst", level: "student", bundleModel }, stubModels)).toEqual(
      stubModels.analyst,
    );
    expect(modelFor({ scoring: false, identity: "analyst", level: "teacher", bundleModel }, stubModels)).toEqual(
      stubModels.analyst,
    );
    expect(modelFor({ scoring: true }, stubModels)).toEqual(stubModels.scoring);
  });

  it("names the identity as events record it", () => {
    expect(identityNameOf(stubPack, "extraction")).toBe("reader");
    expect(identityNameOf(stubPack, "decision")).toBe("chooser");
    expect(identityNameOf(stubPack, "distiller")).toBe("distiller");
    expect(identityNameOf(stubPack, "planning")).toBe("analyst");
    expect(identityNameOf(stubPack, "interpreting")).toBe("analyst");
  });
});
