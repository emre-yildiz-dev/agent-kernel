/**
 * The example receipts are test fixtures (story 100, REQ-586 to REQ-590). The manifest beside the images lists
 * every image and nothing else, with its source, author and licence; each image is within the Inbox's rules or named
 * as a refusal case with its tag; and no image carries metadata.
 *
 * `packages/sim` may not import `packages/kernel`, so the Inbox's image check (`inspectImage`) is restated here from
 * the same declarations: the bounds of `ImageSideBounds` and the tags of `@kernel/domain/errors`. Size first, then
 * the type from the first bytes, then the sides from the header, as the Inbox does.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { strict } from "@kernel/domain/decode";
import { ImageDimensionsRefused, ImageTooLarge, ImageTypeRefused } from "@kernel/domain/errors";
import { ImageSideBounds } from "@kernel/domain/imageBounds";
import { Schema } from "effect";

const FOLDER = resolve(import.meta.dirname, "../../fixtures/receipts");
const DATA_FILES: ReadonlySet<string> = new Set(["manifest.json", "NOTICE"]);
/** The Inbox's limit on one image (AD-22 rule 1), as the simulation's own tests state it. */
const MAX_IMAGE_BYTES = 3_000_000;
const MAX_IMAGES = 10;

const RefusalTag = Schema.Literals([
  new ImageTypeRefused()._tag,
  new ImageTooLarge()._tag,
  new ImageDimensionsRefused()._tag,
]);

const ManifestImage = Schema.Struct({
  file: Schema.NonEmptyString,
  sha256: Schema.NonEmptyString,
  bytes: Schema.Int,
  width: Schema.Int,
  height: Schema.Int,
  source: Schema.NonEmptyString,
  sourceFile: Schema.NonEmptyString,
  split: Schema.NonEmptyString,
  row: Schema.Int,
  dataset: Schema.NonEmptyString,
  author: Schema.NonEmptyString,
  licence: Schema.NonEmptyString,
  licenceUrl: Schema.NonEmptyString,
  changes: Schema.NonEmptyString,
  refusal: Schema.NullOr(RefusalTag),
});

const Manifest = Schema.Struct({
  about: Schema.NonEmptyString,
  licenceVerifiedAt: Schema.Array(Schema.NonEmptyString),
  licenceVerifiedOn: Schema.NonEmptyString,
  images: Schema.Array(ManifestImage),
});

const manifest = Schema.decodeUnknownSync(
  Manifest,
  strict,
)(JSON.parse(readFileSync(resolve(FOLDER, "manifest.json"), "utf8")));
const notice = readFileSync(resolve(FOLDER, "NOTICE"), "utf8");
const bytesOf = (file: string): Uint8Array => new Uint8Array(readFileSync(resolve(FOLDER, file)));

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const startsWith = (bytes: Uint8Array, prefix: ReadonlyArray<number>): boolean =>
  bytes.length >= prefix.length && prefix.every((byte, i) => bytes[i] === byte);
const u16 = (bytes: Uint8Array, at: number): number => ((bytes[at] ?? 0) << 8) | (bytes[at + 1] ?? 0);
const u32 = (bytes: Uint8Array, at: number): number => u16(bytes, at) * 0x10000 + u16(bytes, at + 2);
const ascii = (bytes: Uint8Array, at: number, length: number): string =>
  String.fromCharCode(...bytes.subarray(at, at + length));

/** Every chunk type of a PNG up to `IEND`, in order, and "bytes after IEND" when anything follows it. */
const pngChunks = (bytes: Uint8Array): ReadonlyArray<string> => {
  const types: Array<string> = [];
  let at = 8;
  while (at + 8 <= bytes.length) {
    const type = ascii(bytes, at + 4, 4);
    types.push(type);
    at += 12 + u32(bytes, at);
    if (type === "IEND") break;
  }
  if (at < bytes.length) types.push("bytes after IEND");
  return types;
};

interface Size {
  readonly width: number;
  readonly height: number;
}

/** As the Inbox reads it: the first chunk must be `IHDR` with its length of 13. */
const pngSize = (bytes: Uint8Array): Size | undefined =>
  bytes.length >= 24 && u32(bytes, 8) === 13 && ascii(bytes, 12, 4) === "IHDR"
    ? { width: u32(bytes, 16), height: u32(bytes, 20) }
    : undefined;

const isStartOfFrame = (marker: number): boolean =>
  marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;

/**
 * The markers of a JPEG's header, walked as the Inbox walks them (fill bytes skipped, standalone markers without a
 * length), and its size from the first start of frame, or undefined where the Inbox finds none.
 */
const jpegHeader = (
  bytes: Uint8Array,
): { readonly markers: ReadonlyArray<number>; readonly size: Size | undefined } => {
  const markers: Array<number> = [];
  let i = 2;
  while (i < bytes.length) {
    if (bytes[i] !== 0xff) break;
    while (bytes[i] === 0xff) i++;
    if (i >= bytes.length) break;
    const at = i - 1;
    const marker = bytes[i] ?? 0;
    markers.push(marker);
    i++;
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue;
    if (marker === 0xd9 || marker === 0xda) break;
    if (i + 2 > bytes.length) break;
    const length = u16(bytes, i);
    if (length < 2 || i + length > bytes.length) break;
    if (isStartOfFrame(marker)) {
      return { markers, size: length < 7 ? undefined : { height: u16(bytes, at + 5), width: u16(bytes, at + 7) } };
    }
    i += length;
  }
  return { markers, size: undefined };
};

/** Every marker of a JPEG's header up to its start of scan, for the metadata check. */
const jpegMarkers = (bytes: Uint8Array): ReadonlyArray<number> => {
  const markers: Array<number> = [];
  let i = 2;
  while (i + 1 < bytes.length && bytes[i] === 0xff) {
    while (bytes[i] === 0xff) i++;
    const marker = bytes[i] ?? 0;
    markers.push(marker);
    i++;
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue;
    if (marker === 0xd9 || marker === 0xda) break;
    i += u16(bytes, i);
  }
  return markers;
};

const withinBounds = (side: number): boolean => side >= ImageSideBounds.minimum && side <= ImageSideBounds.maximum;

/** What the Inbox answers for these bytes: "accepted", or the tag it refuses them with. */
const inboxAnswer = (bytes: Uint8Array): string => {
  if (bytes.length > MAX_IMAGE_BYTES) return new ImageTooLarge()._tag;
  const size = startsWith(bytes, PNG_SIGNATURE)
    ? pngSize(bytes)
    : startsWith(bytes, [0xff, 0xd8, 0xff])
      ? jpegHeader(bytes).size
      : undefined;
  if (size === undefined) return new ImageTypeRefused()._tag;
  if (!withinBounds(size.width) || !withinBounds(size.height)) return new ImageDimensionsRefused()._tag;
  return "accepted";
};

/** The PNG chunks an image needs; any other chunk (eXIf, tEXt, iTXt, zTXt, tIME, pHYs, iCCP, ...) is metadata. */
const PNG_IMAGE_CHUNKS: ReadonlySet<string> = new Set(["IHDR", "PLTE", "tRNS", "IDAT", "IEND"]);
/** JPEG markers that carry metadata: APP1 to APP15 (EXIF, XMP, ICC, maker notes) and comments. APP0 is JFIF. */
const isJpegMetadata = (marker: number): boolean => (marker >= 0xe1 && marker <= 0xef) || marker === 0xfe;

/** The metadata an image carries: chunk types or markers outside what the picture needs, or bytes after its end. */
const metadataIn = (bytes: Uint8Array): ReadonlyArray<string> =>
  startsWith(bytes, PNG_SIGNATURE)
    ? pngChunks(bytes).filter((type) => !PNG_IMAGE_CHUNKS.has(type))
    : jpegMarkers(bytes)
        .filter(isJpegMetadata)
        .map((marker) => `FF${marker.toString(16).toUpperCase()}`);

/** Where source code lives: no file there may read the fixtures (REQ-589: the seed, the drill and the receipts command). */
const ROOT = resolve(import.meta.dirname, "../../../..");
const sourceFiles = (dir: string): ReadonlyArray<string> =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.name === "node_modules"
      ? []
      : entry.isDirectory()
        ? sourceFiles(resolve(dir, entry.name))
        : /\.(ts|tsx|js|json)$/.test(entry.name)
          ? [resolve(dir, entry.name)]
          : [],
  );

describe("the example receipts", () => {
  const files = readdirSync(FOLDER).filter((name) => !DATA_FILES.has(name) && !name.startsWith("."));
  const listed = manifest.images.map((image) => image.file);

  it("lists every image of the folder once, and only those, at most ten (REQ-586)", () => {
    expect(listed.length).toBeGreaterThan(0);
    expect(listed.length).toBeLessThanOrEqual(MAX_IMAGES);
    expect(new Set(listed).size).toBe(listed.length);
    expect([...listed].sort()).toEqual([...files].sort());
  });

  it("names each image's source, author and licence in the manifest and in the NOTICE (REQ-586)", () => {
    expect(manifest.licenceVerifiedAt.length).toBeGreaterThan(0);
    for (const image of manifest.images) {
      expect(image.source.startsWith("https://")).toBe(true);
      expect(image.licenceUrl.startsWith("https://")).toBe(true);
      expect(notice).toContain(image.file);
      expect(notice).toContain(image.source);
      expect(notice).toContain(image.licenceUrl);
    }
  });

  it("holds the bytes the manifest pins (REQ-586)", () => {
    for (const image of manifest.images) {
      const bytes = bytesOf(image.file);
      expect({ file: image.file, bytes: bytes.length, ...pngSize(bytes) }).toEqual({
        file: image.file,
        bytes: image.bytes,
        width: image.width,
        height: image.height,
      });
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(image.sha256);
    }
  });

  it("passes the Inbox's format, size and pixel checks, or is refused with the tag its manifest names (REQ-588)", () => {
    const answers = manifest.images.map((image) => ({ file: image.file, answer: inboxAnswer(bytesOf(image.file)) }));
    expect(answers).toEqual(
      manifest.images.map((image) => ({ file: image.file, answer: image.refusal ?? "accepted" })),
    );
    expect(answers.some(({ answer }) => answer === "accepted")).toBe(true);
  });

  it("carries no metadata (REQ-590)", () => {
    const found = manifest.images.map((image) => ({ file: image.file, metadata: metadataIn(bytesOf(image.file)) }));
    expect(found).toEqual(manifest.images.map((image) => ({ file: image.file, metadata: [] })));
  });

  it("finds metadata where an image carries it: the check is not blind", () => {
    const chunk = (type: string, data: Uint8Array): Array<number> => [
      ...[0, 0, 0, data.length],
      ...Array.from(type, (c) => c.charCodeAt(0)),
      ...data,
      0,
      0,
      0,
      0,
    ];
    const ihdr = [0, 0, 1, 0, 0, 0, 1, 0, 8, 2, 0, 0, 0];
    const png = new Uint8Array([
      ...PNG_SIGNATURE,
      ...chunk("IHDR", new Uint8Array(ihdr)),
      ...chunk("eXIf", new Uint8Array([1, 2])),
      ...chunk("IDAT", new Uint8Array([0])),
      ...chunk("IEND", new Uint8Array()),
    ]);
    expect(inboxAnswer(png)).toBe("accepted");
    expect(metadataIn(png)).toEqual(["eXIf"]);
    expect(metadataIn(new Uint8Array([...png, 0, 0]))).toEqual(["eXIf", "bytes after IEND"]);
    const frame = (height: number, width: number) => [
      0xff,
      0xc0,
      0x00,
      0x0b,
      8,
      height >> 8,
      height & 0xff,
      width >> 8,
      width & 0xff,
      1,
      0x11,
      0,
      0,
    ];
    const jpeg = new Uint8Array([
      0xff,
      0xd8,
      0xff,
      0xe1,
      0x00,
      0x04,
      0x45,
      0x78,
      ...frame(600, 400),
      0xff,
      0xda,
      0x00,
      0x02,
    ]);
    expect(metadataIn(jpeg)).toEqual(["FFE1"]);
    expect(inboxAnswer(jpeg)).toBe("accepted");
    expect(inboxAnswer(new Uint8Array([0xff, 0xd8, ...frame(200, 400), 0xff, 0xd9]))).toBe(
      new ImageDimensionsRefused()._tag,
    );
    expect(inboxAnswer(new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02]))).toBe(new ImageTypeRefused()._tag);
  });

  it("is read by no source file: the seed, the drill and the receipts command never use it (REQ-589)", () => {
    const readers = ["packages", "apps"]
      .flatMap((top) => readdirSync(resolve(ROOT, top)).map((name) => resolve(ROOT, top, name, "src")))
      .filter((dir) => existsSync(dir))
      .flatMap(sourceFiles)
      .filter((file) => readFileSync(file, "utf8").includes("fixtures/receipts"));
    expect(readers).toEqual([]);
  });
});
