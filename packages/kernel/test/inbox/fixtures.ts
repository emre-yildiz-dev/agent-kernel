/**
 * Image bytes for the Inbox's tests (story 22). The Inbox reads headers only, so a header followed by filler is enough
 * for the check; the tests that run the walk use real PNGs from `syntheticPng`, here with a `tEXt` chunk when a test
 * plants a marker.
 */
import { syntheticPng } from "../gateway/fixtures/syntheticPng.js";

const concat = (...parts: ReadonlyArray<Uint8Array | ReadonlyArray<number>>): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

const be32 = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const be16 = (n: number) => [(n >>> 8) & 0xff, n & 0xff];
const ascii = (text: string) => Array.from(text, (c) => c.charCodeAt(0));

/** Bytes of `size` with `head` at the start, the rest zero. */
export const padded = (head: Uint8Array, size: number): Uint8Array => {
  const out = new Uint8Array(Math.max(size, head.length));
  out.set(head);
  return out;
};

export const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** A PNG signature and an IHDR of `width` × `height` (CRC not checked by the Inbox), then an empty IEND. */
export const pngHeader = (width: number, height: number): Uint8Array =>
  concat(
    PNG_SIGNATURE,
    be32(13),
    ascii("IHDR"),
    be32(width),
    be32(height),
    [8, 0, 0, 0, 0],
    [0, 0, 0, 0],
    be32(0),
    ascii("IEND"),
    [0xae, 0x42, 0x60, 0x82],
  );

/** A PNG signature whose first chunk is not IHDR. */
export const pngWithoutIhdr = (): Uint8Array =>
  concat(PNG_SIGNATURE, be32(4), ascii("tEXt"), ascii("abcd"), [0, 0, 0, 0], new Uint8Array(16));

/**
 * A JPEG header: SOI, an APP0 segment, a DQT segment with a fill byte before it, a restart marker, then a baseline SOF0
 * of `width` × `height`, then EOI.
 */
export const jpegHeader = (width: number, height: number, sof = 0xc0): Uint8Array =>
  concat(
    [0xff, 0xd8],
    [0xff, 0xe0, ...be16(16), ...ascii("JFIF"), 0, 1, 1, 0, 0, 1, 0, 1, 0, 0],
    [0xff, 0xff, 0xdb, ...be16(4), 0, 0],
    [0xff, 0xd0],
    [0xff, sof, ...be16(17), 8, ...be16(height), ...be16(width), 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1],
    [0xff, 0xd9],
  );

/** A JPEG cut inside its first segment: the APP0 length runs past the end. */
export const truncatedJpeg = (): Uint8Array => concat([0xff, 0xd8, 0xff, 0xe0, ...be16(16)], ascii("JFIF"));

/** A JPEG that starts its scan before any frame. */
export const jpegScanBeforeFrame = (): Uint8Array => concat([0xff, 0xd8, 0xff, 0xda, ...be16(2)], [0xff, 0xd9]);

/** A WebP header: RIFF, a size, WEBP, VP8. */
export const webpHeader = (): Uint8Array => concat(ascii("RIFF"), be32(100), ascii("WEBPVP8 "), new Uint8Array(32));

export const pdfHeader = (): Uint8Array => concat(ascii("%PDF-1.7\n"), new Uint8Array(32));

export const gifHeader = (): Uint8Array => concat(ascii("GIF89a"), [0x00, 0x02, 0x00, 0x02], new Uint8Array(32));

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

const crc32 = (bytes: Uint8Array): number => {
  let c = 0xffffffff;
  for (const byte of bytes) c = (CRC_TABLE[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

/** A real `width` × `height` PNG from `syntheticPng` with a `tEXt` chunk holding `text` right after the IHDR. */
export const pngWithText = (seed: number, text: string, width = 300, height = 300): Uint8Array => {
  const png = syntheticPng(seed, width, height);
  const body = concat(ascii("tEXt"), ascii("Comment"), [0], ascii(text));
  const chunk = concat(be32(body.length - 4), body, be32(crc32(body)));
  // Signature (8) + IHDR chunk (4 + 4 + 13 + 4 = 25).
  return concat(png.subarray(0, 33), chunk, png.subarray(33));
};

export { syntheticPng };
