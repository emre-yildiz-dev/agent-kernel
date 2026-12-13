import { describe, expect, it } from "@effect/vitest";
import { LabelledCount, Money, Probability, TokenCount, TrustLabel } from "../src/numbers.js";
import { decodes, UUID7 } from "./helpers.js";

const LABELS = ["counted", "reported", "converted", "estimated"] as const;

describe("labelled numbers (REQ-023)", () => {
  it("passes the four labels", () => {
    for (const label of LABELS) {
      expect(decodes(TrustLabel, label), label).toBe(true);
      expect(decodes(LabelledCount, { value: 3, label }), label).toBe(true);
    }
  });

  it("refuses a count without a label and one labelled guessed", () => {
    expect(decodes(LabelledCount, { value: 3 })).toBe(false);
    expect(decodes(LabelledCount, { value: 3, label: "guessed" })).toBe(false);
  });

  it("refuses a negative or fractional count", () => {
    expect(decodes(LabelledCount, { value: -1, label: "counted" })).toBe(false);
    expect(decodes(LabelledCount, { value: 1.5, label: "counted" })).toBe(false);
  });
});

describe("money (REQ-024)", () => {
  it("decodes integer micro-USD with a label and a price-list version", () => {
    expect(decodes(Money, { microUsd: 1500, label: "converted", priceListVersionId: UUID7 })).toBe(true);
  });

  it("refuses 1.5 micro-USD", () => {
    expect(decodes(Money, { microUsd: 1.5, label: "converted", priceListVersionId: UUID7 })).toBe(false);
  });

  it("refuses money without a price-list version or without a label", () => {
    expect(decodes(Money, { microUsd: 1500, label: "converted" })).toBe(false);
    expect(decodes(Money, { microUsd: 1500, priceListVersionId: UUID7 })).toBe(false);
  });
});

describe("token counts (REQ-026)", () => {
  it("passes the sources provider and scripted", () => {
    expect(decodes(TokenCount, { value: 10, label: "reported", source: "provider" })).toBe(true);
    expect(decodes(TokenCount, { value: 10, label: "estimated", source: "scripted" })).toBe(true);
  });

  it("refuses a token count with no source, or an unknown one", () => {
    expect(decodes(TokenCount, { value: 10, label: "reported" })).toBe(false);
    expect(decodes(TokenCount, { value: 10, label: "reported", source: "tokenizer" })).toBe(false);
  });
});

describe("probability", () => {
  it("passes 0 to 1 and refuses outside or not finite", () => {
    expect(decodes(Probability, 0)).toBe(true);
    expect(decodes(Probability, 1)).toBe(true);
    expect(decodes(Probability, 0.9)).toBe(true);
    expect(decodes(Probability, 1.01)).toBe(false);
    expect(decodes(Probability, -0.01)).toBe(false);
    expect(decodes(Probability, Number.NaN)).toBe(false);
  });
});
