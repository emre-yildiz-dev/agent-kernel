/**
 * PNG bytes for the upload's tests (story 32, REQ-549): the signature and an `IHDR` chunk stating a width and a height,
 * then `extra` bytes of a pattern. Enough for the header read; no image decoder is involved in the tests.
 */
const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const uint32 = (n: number): Array<number> => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];

/** The bytes of a `width` by `height` PNG header followed by `extra` pattern bytes. */
export const pngBytes = (width: number, height: number, extra = 2048): Uint8Array<ArrayBuffer> => {
  const ihdr = [
    ...uint32(13),
    ...[0x49, 0x48, 0x44, 0x52], // "IHDR"
    ...uint32(width),
    ...uint32(height),
    ...[8, 0, 0, 0, 0], // bit depth, colour type, compression, filter, interlace
    ...[0, 0, 0, 0], // CRC, not checked by the header read
  ];
  const bytes = new Uint8Array(SIGNATURE.length + ihdr.length + extra);
  bytes.set([...SIGNATURE, ...ihdr]);
  for (let i = 0; i < extra; i++) bytes[SIGNATURE.length + ihdr.length + i] = (i * 7) % 251;
  return bytes;
};

/** A file holding a `width` by `height` PNG, named and typed as given (a PNG by default). */
export const pngFile = (name: string, width: number, height: number, options?: { extra?: number; type?: string }) =>
  new File([pngBytes(width, height, options?.extra)], name, { type: options?.type ?? "image/png" });

/** The lowercase hex SHA-256 of `blob`'s bytes. */
export const sha256Hex = async (blob: Blob): Promise<string> =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer())))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
