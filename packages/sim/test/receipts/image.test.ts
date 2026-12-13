import { describe, expect, it } from "@effect/vitest";
import { ImageSideBounds } from "@kernel/domain/imageBounds";
import { glyph, printable } from "@kernel/sim/receipts/font";
import { generateReceipts, merchantProfiles } from "@kernel/sim/receipts/generate";
import { MAX_LINE_LENGTH, receiptLines, renderReceiptImage } from "@kernel/sim/receipts/image";

const receipts = generateReceipts({ seed: 1, count: 50, prefix: "I1", from: "2026-11-02", days: 5 });

/** Width and height from a PNG's IHDR chunk, which follows the 8-byte signature and the chunk's length and type. */
const dimensions = (png: Uint8Array) => {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
};

const expectWithinBounds = (png: Uint8Array) => {
  const { width, height } = dimensions(png);
  for (const side of [width, height]) {
    expect(side).toBeGreaterThanOrEqual(ImageSideBounds.minimum);
    expect(side).toBeLessThanOrEqual(ImageSideBounds.maximum);
  }
};

describe("the receipt image", () => {
  it("prints every field exactly as the fields hold it", () => {
    for (const { fields } of receipts) {
      const lines = receiptLines(fields);
      expect(lines).toContain(fields.merchant.name);
      expect(lines).toContain(`CLASS ${fields.merchant.merchantClass}`);
      expect(lines).toContain(`RECEIPT NO ${fields.receiptNumber}`);
      expect(lines).toContain(`DATE ${fields.date}`);
      for (const line of lines) for (const char of line) expect(printable.has(char)).toBe(true);
    }
  });

  it("is pure: the same fields give the same bytes", () => {
    const [receipt] = receipts;
    if (receipt === undefined) throw new Error("a receipt");
    expect(renderReceiptImage(receipt.fields)).toEqual(receipt.image);
  });

  it("refuses a character the font cannot print, rather than skipping it", () => {
    expect(() => glyph("€")).toThrow(RangeError);
    const [receipt] = receipts;
    if (receipt === undefined) throw new Error("a receipt");
    expect(() =>
      renderReceiptImage({ ...receipt.fields, merchant: { ...receipt.fields.merchant, name: "CAFÉ" } }),
    ).toThrow(RangeError);
  });

  it("has glyphs of seven rows of five dots", () => {
    for (const char of printable) {
      const rows = glyph(char);
      expect(rows.length).toBe(7);
      for (const row of rows) expect(row.length).toBe(5);
    }
  });

  it("has every side between 256 and 1,568 pixels (REQ-512)", () => {
    // Enough receipts to draw every merchant, so the narrowest and the widest receipt the generator makes are in it.
    // A one-letter prefix keeps the receipt-number line short, so the merchant and class lines set the width.
    const pool = generateReceipts({ seed: 91, count: 200, prefix: "S", from: "2026-11-02", days: 20 });
    const byWidth = [...pool].sort((a, b) => dimensions(a.image).width - dimensions(b.image).width);
    const shortest = byWidth[0];
    const longest = byWidth[byWidth.length - 1];
    if (shortest === undefined || longest === undefined) throw new Error("receipts");
    const merchants = merchantProfiles.flatMap((profile) => profile.merchants.map((merchant) => merchant.name));
    expect(new Set(pool.map((r) => r.fields.merchant.name))).toEqual(new Set(merchants));
    const hundred = generateReceipts({ seed: 512, count: 100, prefix: "B91", from: "2026-11-02", days: 30 });
    for (const receipt of [shortest, longest, ...hundred]) expectWithinBounds(receipt.image);
    expect(dimensions(shortest.image).height).toBe(328);
    expect(dimensions(longest.image).width).toBeGreaterThan(dimensions(shortest.image).width);
  });

  it("stays within 1,568 pixels at the longest line it prints, and refuses a longer one", () => {
    const [receipt] = receipts;
    if (receipt === undefined) throw new Error("a receipt");
    const withLine = (length: number) => ({
      ...receipt.fields,
      receiptNumber: "9".repeat(length - "RECEIPT NO ".length),
    });
    expectWithinBounds(renderReceiptImage(withLine(MAX_LINE_LENGTH)));
    expect(dimensions(renderReceiptImage(withLine(MAX_LINE_LENGTH))).width).toBe(1_552);
    expect(() => renderReceiptImage(withLine(MAX_LINE_LENGTH + 1))).toThrow(RangeError);
  });
});
