/**
 * The basis `convert` stamps on money (story 63, REQ-591): a list-price-equivalent price gives money with that basis;
 * a billed price, or one that states no basis, gives money with no basis key at all.
 */
import { describe, expect, it } from "@effect/vitest";
import { PriceListVersionId } from "@kernel/domain/ids";
import { Money } from "@kernel/domain/numbers";
import { basisOf, convert, type Price, type PriceList } from "@kernel/kernel/gateway/priceList";
import { Schema } from "effect";

const versionId = PriceListVersionId.make("01937a00-0000-7000-8063-000000000001");

const price = (provider: Price["provider"], modelId: string, basis?: Price["basis"]): Price => ({
  provider,
  modelId,
  inputMicroUsdPerMillion: 1_000_000,
  outputMicroUsdPerMillion: 2_000_000,
  maxOutputTokens: 1000,
  ...(basis === undefined ? {} : { basis }),
});

const list: PriceList = {
  priceListVersionId: versionId,
  prices: [
    price("bedrock", "test-bedrock-model", "billed"),
    price("bedrock", "test-unstated-model"),
    price("opencode-go", "test-teacher-model", "list-price equivalent"),
  ],
};

describe("convert: price basis (story 63, REQ-591)", () => {
  it("a billed price gives money with no basis key", () => {
    const money = convert({ provider: "bedrock", modelId: "test-bedrock-model" }, 1000, 500, list);
    expect(money).toEqual({ microUsd: 2000, label: "converted", priceListVersionId: versionId });
    expect(money !== undefined && "basis" in money).toBe(false);
  });

  it("a price that states no basis is billed: money with no basis key", () => {
    const money = convert({ provider: "bedrock", modelId: "test-unstated-model" }, 1000, 500, list);
    expect(money).toEqual({ microUsd: 2000, label: "converted", priceListVersionId: versionId });
    expect(money !== undefined && "basis" in money).toBe(false);
  });

  it("a list-price-equivalent price gives converted money with that basis", () => {
    const money = convert({ provider: "opencode-go", modelId: "test-teacher-model" }, 1000, 500, list);
    expect(money).toEqual({
      microUsd: 2000,
      label: "converted",
      priceListVersionId: versionId,
      basis: "list-price equivalent",
    });
    expect(() => Schema.encodeUnknownSync(Money)(money)).not.toThrow();
  });

  it("basisOf: a stated basis is kept, an absent one reads billed", () => {
    expect(basisOf(price("bedrock", "test-bedrock-model"))).toBe("billed");
    expect(basisOf(price("bedrock", "test-bedrock-model", "billed"))).toBe("billed");
    expect(basisOf(price("opencode-go", "test-teacher-model", "list-price equivalent"))).toBe("list-price equivalent");
  });
});
