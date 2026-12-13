/**
 * The Inbox's image check (story 22, REQ-332, REQ-333, REQ-511, AD-22 rule 1): size, then type from the first bytes,
 * then the sides from the header. Nothing is decoded.
 */
import { describe, expect, it } from "@effect/vitest";
import { ImageSideBounds } from "@kernel/domain/imageBounds";
import { inspectImage } from "@kernel/kernel/inbox/image";
import {
  gifHeader,
  jpegHeader,
  jpegScanBeforeFrame,
  padded,
  pdfHeader,
  pngHeader,
  pngWithoutIhdr,
  syntheticPng,
  truncatedJpeg,
  webpHeader,
} from "./fixtures.js";

const MAX = 3_000_000;

/** The tag of a refusal, or the media type of an accepted image. */
const verdict = (bytes: Uint8Array, max = MAX): string => {
  const inspected = inspectImage(bytes, max);
  return "_tag" in inspected ? inspected._tag : inspected.mediaType;
};

describe("REQ-332: the type comes from the bytes", () => {
  it("accepts a PNG as image/png", () => {
    expect(verdict(syntheticPng(1, 400, 400))).toBe("image/png");
  });

  it("refuses WebP (RIFF/WEBP), PDF and GIF bytes", () => {
    expect(verdict(webpHeader())).toBe("ImageTypeRefused");
    expect(verdict(pdfHeader())).toBe("ImageTypeRefused");
    expect(verdict(gifHeader())).toBe("ImageTypeRefused");
    expect(verdict(new Uint8Array())).toBe("ImageTypeRefused");
  });
});

describe("REQ-333: the size limit", () => {
  it("refuses one byte over the limit and 4 MB; accepts the limit exactly", () => {
    expect(verdict(padded(jpegHeader(800, 600), 3_000_001))).toBe("ImageTooLarge");
    expect(verdict(padded(jpegHeader(800, 600), 4_000_000))).toBe("ImageTooLarge");
    expect(verdict(padded(jpegHeader(800, 600), 3_000_000))).toBe("image/jpeg");
  });

  it("checks the size before the type", () => {
    expect(verdict(padded(gifHeader(), 3_000_001))).toBe("ImageTooLarge");
  });

  it("reads the limit it is handed", () => {
    expect(verdict(pngHeader(300, 300), 10)).toBe("ImageTooLarge");
  });
});

describe("REQ-511: the sides from the header", () => {
  it("accepts a JPEG of 1,568 × 1,176 and refuses one of 1,600 × 1,200", () => {
    expect(verdict(jpegHeader(1_568, 1_176))).toBe("image/jpeg");
    expect(verdict(jpegHeader(1_600, 1_200))).toBe("ImageDimensionsRefused");
  });

  it("refuses a PNG of 400 × 246", () => {
    expect(verdict(pngHeader(400, 246))).toBe("ImageDimensionsRefused");
  });

  it("accepts the edges 256 and 1,568 and refuses one past each", () => {
    const { minimum, maximum } = ImageSideBounds;
    expect(verdict(pngHeader(minimum, maximum))).toBe("image/png");
    expect(verdict(pngHeader(maximum, minimum))).toBe("image/png");
    expect(verdict(jpegHeader(minimum, maximum))).toBe("image/jpeg");
    expect(verdict(pngHeader(minimum - 1, 400))).toBe("ImageDimensionsRefused");
    expect(verdict(pngHeader(400, maximum + 1))).toBe("ImageDimensionsRefused");
    expect(verdict(jpegHeader(maximum + 1, 400))).toBe("ImageDimensionsRefused");
    expect(verdict(jpegHeader(400, minimum - 1))).toBe("ImageDimensionsRefused");
    expect(verdict(pngHeader(0, 0))).toBe("ImageDimensionsRefused");
  });

  it("reads a progressive frame (SOF2) as well as a baseline one", () => {
    expect(verdict(jpegHeader(800, 600, 0xc2))).toBe("image/jpeg");
    expect(verdict(jpegHeader(2_000, 600, 0xc2))).toBe("ImageDimensionsRefused");
  });

  it("refuses a headerless image as a refused type", () => {
    expect(verdict(pngWithoutIhdr())).toBe("ImageTypeRefused");
    // An IHDR whose length field is not 13: its sides would be read from outside the header.
    const badLength = pngHeader(400, 400);
    badLength[11] = 12;
    expect(verdict(badLength)).toBe("ImageTypeRefused");
    expect(verdict(pngHeader(400, 400).subarray(0, 23))).toBe("ImageTypeRefused");
    expect(verdict(truncatedJpeg())).toBe("ImageTypeRefused");
    expect(verdict(jpegScanBeforeFrame())).toBe("ImageTypeRefused");
    expect(verdict(new Uint8Array([0xff, 0xd8, 0xff]))).toBe("ImageTypeRefused");
    // A frame segment whose length runs past the end.
    const header = jpegHeader(800, 600);
    expect(verdict(header.subarray(0, header.length - 6))).toBe("ImageTypeRefused");
  });

  it("skips a define-table marker (C4), which is not a frame", () => {
    expect(verdict(jpegHeader(800, 600, 0xc4))).toBe("ImageTypeRefused");
  });
});
