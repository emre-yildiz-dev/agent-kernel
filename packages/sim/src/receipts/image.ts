/**
 * The image of a synthetic receipt (story 34, AD-22): a grayscale PNG that prints the merchant, its tax number and
 * registered class, the date, the receipt number and the total. Pure: the same fields always give the same bytes, and
 * the unique receipt number makes every receipt's bytes, and so its image id, unique. Every side lies between 256 and
 * 1,568 pixels (story 91, REQ-512, AD-22 rule 1): six lines are 328 pixels high, and a line is at most 62 characters.
 */

import { ImageSideBounds } from "@kernel/domain/imageBounds";
import { amountText } from "@kernel/receipts/rules";
import { GLYPH_HEIGHT, GLYPH_WIDTH, glyph } from "./font.js";
import type { SyntheticFields } from "./generate.js";
import { encodeGrayPng } from "./png.js";

/** Pixels per glyph dot. Large enough for a real model to read, and for six lines to pass the lower bound. */
const SCALE = 4;
const MARGIN = 8 * SCALE;
const ADVANCE = (GLYPH_WIDTH + 1) * SCALE;
const LINE_HEIGHT = (GLYPH_HEIGHT + 4) * SCALE;
const PAPER = 255;
const INK = 0;

/** The longest line whose image stays within the upper bound: 64 + 62 × 24 = 1,552 pixels. */
export const MAX_LINE_LENGTH = Math.floor((ImageSideBounds.maximum - 2 * MARGIN) / ADVANCE);

/** The lines a receipt prints: each field exactly as the fields hold it, so an extractor can read it back. */
export const receiptLines = (fields: SyntheticFields): ReadonlyArray<string> => [
  fields.merchant.name,
  `TAX NO ${fields.merchant.taxNumber}`,
  `CLASS ${fields.merchant.merchantClass}`,
  `DATE ${fields.date}`,
  `RECEIPT NO ${fields.receiptNumber}`,
  `TOTAL ${amountText(fields.amount)}`,
];

/**
 * The receipt's PNG bytes. Throws if a field holds a character the font cannot print, or makes a line longer than
 * `MAX_LINE_LENGTH`: a cut line would no longer print the field exactly.
 */
export const renderReceiptImage = (fields: SyntheticFields): Uint8Array => {
  const lines = receiptLines(fields);
  const columns = Math.max(...lines.map((line) => line.length));
  if (columns > MAX_LINE_LENGTH) throw new RangeError(`a receipt line is longer than ${MAX_LINE_LENGTH} characters`);
  const width = Math.max(ImageSideBounds.minimum, 2 * MARGIN + columns * ADVANCE);
  const height = 2 * MARGIN + lines.length * LINE_HEIGHT;
  const pixels = new Uint8Array(width * height).fill(PAPER);

  lines.forEach((line, row) => {
    Array.from(line).forEach((char, column) => {
      const x0 = MARGIN + column * ADVANCE;
      const y0 = MARGIN + row * LINE_HEIGHT;
      glyph(char).forEach((dots, gy) => {
        dots.forEach((ink, gx) => {
          if (!ink) return;
          for (let dy = 0; dy < SCALE; dy++) {
            const start = (y0 + gy * SCALE + dy) * width + x0 + gx * SCALE;
            pixels.fill(INK, start, start + SCALE);
          }
        });
      });
    });
  });

  return encodeGrayPng({ width, height, pixels });
};
