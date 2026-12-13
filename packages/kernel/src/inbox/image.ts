/**
 * The image check of the Inbox (story 22, REQ-332, REQ-333, REQ-511, AD-22 rule 1). Pure: the size first, then the
 * type from the first bytes, then the dimensions from the image header. Nothing is decoded: what the upload declares
 * is never read, and no pixel is touched.
 *
 * - PNG: the 8-byte signature, then the first chunk must be `IHDR` with its length of 13; width and height are
 *   big-endian at 16 and 20.
 * - JPEG: `FF D8 FF`; the markers are walked from offset 2 (fill `FF` bytes skipped; standalone markers `D0`–`D7` and
 *   `01` carry no length) up to the first start-of-frame (`C0`–`CF` but `C4`, `C8`, `CC`), whose height is at +5 and
 *   width at +7 of the marker. An end of image or start of scan before it, or a segment past the end, is refused.
 */
import { ImageDimensionsRefused, ImageTooLarge, ImageTypeRefused } from "@kernel/domain/errors";
import { ImageSideBounds } from "@kernel/domain/imageBounds";

/** The two types the Inbox stores. */
export type StoredMediaType = "image/jpeg" | "image/png";

/** What the check refuses an image with: one of three field-free tags. */
export type ImageRefusal = ImageTypeRefused | ImageTooLarge | ImageDimensionsRefused;

/** An accepted image's media type, read from its bytes. */
export interface InspectedImage {
  readonly mediaType: StoredMediaType;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const IHDR = [0x49, 0x48, 0x44, 0x52] as const;

const startsWith = (bytes: Uint8Array, prefix: ReadonlyArray<number>, at = 0): boolean =>
  bytes.length >= at + prefix.length && prefix.every((byte, i) => bytes[at + i] === byte);

const u16 = (bytes: Uint8Array, at: number): number => ((bytes[at] ?? 0) << 8) | (bytes[at + 1] ?? 0);
const u32 = (bytes: Uint8Array, at: number): number => u16(bytes, at) * 0x10000 + u16(bytes, at + 2);

interface Size {
  readonly width: number;
  readonly height: number;
}

/** A PNG's size from its IHDR, or undefined when there is no IHDR where the format puts it. */
const pngSize = (bytes: Uint8Array): Size | undefined =>
  bytes.length >= 24 && u32(bytes, 8) === 13 && startsWith(bytes, IHDR, 12)
    ? { width: u32(bytes, 16), height: u32(bytes, 20) }
    : undefined;

/** Whether a JPEG marker is a start of frame: `C0`–`CF` but DHT (`C4`), JPG (`C8`) and DAC (`CC`). */
const isStartOfFrame = (marker: number): boolean =>
  marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;

/** A JPEG's size from its first start of frame, or undefined when the header does not reach one. */
const jpegSize = (bytes: Uint8Array): Size | undefined => {
  let i = 2;
  while (i < bytes.length) {
    if (bytes[i] !== 0xff) return undefined;
    while (bytes[i] === 0xff) i++;
    if (i >= bytes.length) return undefined;
    const at = i - 1;
    const marker = bytes[i] ?? 0;
    i++;
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue;
    if (marker === 0xd9 || marker === 0xda) return undefined;
    if (i + 2 > bytes.length) return undefined;
    const length = u16(bytes, i);
    if (length < 2 || i + length > bytes.length) return undefined;
    if (isStartOfFrame(marker)) {
      if (length < 7) return undefined;
      return { height: u16(bytes, at + 5), width: u16(bytes, at + 7) };
    }
    i += length;
  }
  return undefined;
};

const withinBounds = (side: number): boolean => side >= ImageSideBounds.minimum && side <= ImageSideBounds.maximum;

/**
 * Checks one image: at most `maxBytes` bytes, JPEG or PNG by its first bytes, with a header that gives both sides
 * within the bounds. Returns the media type, or the refusal.
 */
export const inspectImage = (bytes: Uint8Array, maxBytes: number): InspectedImage | ImageRefusal => {
  if (bytes.length > maxBytes) return new ImageTooLarge();
  let mediaType: StoredMediaType;
  let size: Size | undefined;
  if (startsWith(bytes, PNG_SIGNATURE)) {
    mediaType = "image/png";
    size = pngSize(bytes);
  } else if (startsWith(bytes, [0xff, 0xd8, 0xff])) {
    mediaType = "image/jpeg";
    size = jpegSize(bytes);
  } else {
    return new ImageTypeRefused();
  }
  if (size === undefined) return new ImageTypeRefused();
  if (!withinBounds(size.width) || !withinBounds(size.height)) return new ImageDimensionsRefused();
  return { mediaType };
};

/** Whether the check refused the image. */
export const isRefusal = (inspected: InspectedImage | ImageRefusal): inspected is ImageRefusal => "_tag" in inspected;
