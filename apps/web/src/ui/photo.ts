/**
 * Preparing a receipt photo before it is sent (stories 31 and 32, AD-22 rule 4 as of architecture 1.6.25, REQ-344,
 * REQ-513, REQ-549). A PNG that already meets the Inbox's limits (each side 256 to 1,568 pixels, at most 3,000,000 bytes)
 * is sent as it is, byte for byte, with whatever chunks it holds; its type and sides are read from its header, with no
 * decode. Every other photo, every JPEG included, is scaled to at most 1,568 pixels on its long side and re-encoded as
 * JPEG even when it fits, and re-encoding drops the photo's metadata, such as a location (AD-22 rule 4). A photo whose
 * short side would then fall below 256 pixels is refused before it is encoded: too long and narrow when no size within
 * the limits could hold its proportions, too small when it is small on both sides. The kernel does not rely on this:
 * its own limits are 3,000,000 bytes and 256 to 1,568 pixels a side, as received (AD-22 rule 1).
 *
 * Effect UI's `Canvas` draws shapes from data into a canvas it shows; it encodes nothing
 * (`repos/effect/packages/effect/src/ui/html/Canvas.ts`). So decoding and encoding run on a detached browser canvas
 * behind `PhotoCanvas`, a narrow seam: a test provides one that reports a decoded size and records the size it is asked
 * to encode at, and the real sizing and short-side check run. `ShrinkPhoto` is the `Command.Service` the upload issues.
 */
import { ImageSideBounds } from "@kernel/domain/imageBounds";
import { Context, Effect, Layer, Schema, type Scope } from "effect";
import { Command } from "effect/ui";

/** The long side of a shrunk photo, in pixels: the Inbox's largest side (AD-22). */
export const MAX_LONG_SIDE = ImageSideBounds.maximum;

/** The short side a shrunk photo needs at least, in pixels: the Inbox's smallest side (AD-22). */
export const MIN_SHORT_SIDE = ImageSideBounds.minimum;

/** The largest upload, in bytes: 3 MB, with MB as 1,000,000 bytes (architecture, "Sizes"). */
export const MAX_UPLOAD_BYTES = 3_000_000;

/** The JPEG quality of the re-encoded photo. */
export const JPEG_QUALITY = 0.85;

/** The image types the kernel stores (AD-22 rule 1). WebP was left on 2026-12-12 (architecture, deferred table). */
export const ACCEPTED_TYPES: ReadonlyArray<string> = ["image/jpeg", "image/png"];

/** A size in pixels. */
export type Size = { readonly width: number; readonly height: number };

/**
 * The size a `width` by `height` image is drawn at so that its long side is at most `max`: the proportions kept, each
 * side rounded to whole pixels and at least 1. An image already within `max` keeps its size; nothing is enlarged.
 */
export const fitWithin = (width: number, height: number, max: number = MAX_LONG_SIDE): Size => {
  const long = Math.max(width, height);
  if (long <= max) return { width, height };
  const scale = max / long;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
};

/**
 * Why a `width` by `height` photo cannot be sent once shrunk: its short side after `fitWithin` is under 256 pixels.
 * `narrow` when no size within the limits could hold its proportions (long side over short side above 1,568 / 256),
 * shrunk or not; `small` when it is small on both sides and a larger photo of the same shape would do.
 */
export const shortSideRefusal = (width: number, height: number): "narrow" | "small" | undefined => {
  const size = fitWithin(width, height);
  if (Math.min(size.width, size.height) >= MIN_SHORT_SIDE) return undefined;
  return Math.max(width, height) * MIN_SHORT_SIDE > Math.min(width, height) * MAX_LONG_SIDE ? "narrow" : "small";
};

/** Whether `bytes` start with the PNG signature. The type is read from the file's first bytes, not its name. */
export const isPngSignature = (bytes: Uint8Array): boolean =>
  [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((byte, i) => bytes[i] === byte);

/** Whether the shrunk photo may be sent: at most 3,000,000 bytes. */
export const withinUploadLimit = (bytes: number): boolean => bytes <= MAX_UPLOAD_BYTES;

/** The browser could not decode or re-encode the photo. Field-free (AD-18). */
export class PhotoUnreadable extends Schema.TaggedError<PhotoUnreadable>()("PhotoUnreadable", {}) {}

/** The shrunk photo's short side would fall under 256 pixels: it is too long and narrow. Field-free. */
export class PhotoTooNarrow extends Schema.TaggedError<PhotoTooNarrow>()("PhotoTooNarrow", {}) {}

/** The photo's short side is under 256 pixels without any shrink: it is too small. Field-free. */
export class PhotoTooSmall extends Schema.TaggedError<PhotoTooSmall>()("PhotoTooSmall", {}) {}

// THE CANVAS SEAM

/** A decoded photo: its size, and its encoding as JPEG at a given size. Lives as long as the scope of `open`. */
export type OpenedPhoto = Readonly<{
  width: number;
  height: number;
  encode: (size: Size) => Effect.Effect<Blob, PhotoUnreadable>;
}>;

/** Decodes a photo for the shrink. The browser's layer uses `createImageBitmap` and a detached canvas. */
export class PhotoCanvas extends Context.Service<
  PhotoCanvas,
  { readonly open: (file: Blob) => Effect.Effect<OpenedPhoto, PhotoUnreadable, Scope.Scope> }
>()("@kernel/web/PhotoCanvas") {
  static readonly browser: Layer.Layer<PhotoCanvas> = Layer.succeed(PhotoCanvas)({
    open: (file) =>
      Effect.acquireRelease(
        Effect.tryPromise({ try: () => createImageBitmap(file), catch: () => new PhotoUnreadable() }),
        (bitmap) => Effect.sync(() => bitmap.close()),
      ).pipe(
        Effect.map((bitmap) => ({
          width: bitmap.width,
          height: bitmap.height,
          encode: (size: Size) =>
            Effect.suspend(() => {
              const canvas = document.createElement("canvas");
              canvas.width = size.width;
              canvas.height = size.height;
              const context = canvas.getContext("2d");
              if (context === null) return Effect.fail(new PhotoUnreadable());
              context.drawImage(bitmap, 0, 0, size.width, size.height);
              return Effect.callback<Blob, PhotoUnreadable>((resume) => {
                canvas.toBlob(
                  (blob) => resume(blob === null ? Effect.fail(new PhotoUnreadable()) : Effect.succeed(blob)),
                  "image/jpeg",
                  JPEG_QUALITY,
                );
              });
            }),
        })),
      ),
  });
}

/**
 * The shrink over any canvas: decode, refuse a short side under 256 pixels after `fitWithin`, encode as JPEG at
 * `fitWithin`'s size. A defect of the canvas becomes `PhotoUnreadable`: it must not crash the component that issued the
 * Command.
 */
export const shrinkWith = (
  canvas: PhotoCanvas["Service"],
  file: Blob,
): Effect.Effect<Blob, PhotoUnreadable | PhotoTooNarrow | PhotoTooSmall> =>
  Effect.scoped(
    Effect.gen(function* () {
      const photo = yield* canvas.open(file);
      const refusal = shortSideRefusal(photo.width, photo.height);
      if (refusal === "narrow") return yield* new PhotoTooNarrow();
      if (refusal === "small") return yield* new PhotoTooSmall();
      return yield* photo.encode(fitWithin(photo.width, photo.height));
    }),
  ).pipe(Effect.catchDefect(() => Effect.fail(new PhotoUnreadable())));

/**
 * A PNG's width and height from its header: the signature, then the `IHDR` chunk, whose first two fields are the
 * width and the height as big-endian 32-bit integers (bytes 16 to 24). `undefined` when `bytes` do not start so.
 */
export const pngHeaderSize = (bytes: Uint8Array): Size | undefined => {
  if (bytes.length < 24 || !isPngSignature(bytes)) return undefined;
  if (String.fromCharCode(bytes[12] ?? 0, bytes[13] ?? 0, bytes[14] ?? 0, bytes[15] ?? 0) !== "IHDR") return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
};

/**
 * Whether `file` is sent as it is (REQ-549): a PNG by its first bytes, at most 3,000,000 bytes, each side in its
 * header between 256 and 1,568 pixels. Nothing is decoded or encoded, as the Inbox reads sizes from the header (AD-22
 * rule 1). Bytes that cannot be read mean "no": the shrink then says why. An interrupt stays an interrupt.
 */
export const sendsUnchanged = (file: Blob): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    if (file.size > MAX_UPLOAD_BYTES) return false;
    const head = yield* Effect.tryPromise(() => file.slice(0, 24).arrayBuffer());
    const size = pngHeaderSize(new Uint8Array(head));
    return (
      size !== undefined && [size.width, size.height].every((side) => side >= MIN_SHORT_SIDE && side <= MAX_LONG_SIDE)
    );
  }).pipe(Effect.catch(() => Effect.succeed(false)));

/** Shrinks one chosen photo. Its result is the JPEG to send; its failure, why it cannot be sent. */
export class ShrinkPhoto extends Command.Service<ShrinkPhoto>()("@kernel/web/ShrinkPhoto", {
  args: { file: Schema.instanceOf(File) },
  success: Schema.instanceOf(Blob),
  error: Schema.Union([PhotoUnreadable, PhotoTooNarrow, PhotoTooSmall]),
  mode: "switch",
}) {
  /** The shrink over whichever `PhotoCanvas` is provided: a test's, or the browser's. */
  static readonly layerCanvas = this.toLayer(
    Effect.gen(function* () {
      const canvas = yield* PhotoCanvas;
      return ({ file }) => shrinkWith(canvas, file);
    }),
  );

  /** The shrink on the browser's canvas. */
  static readonly layer = ShrinkPhoto.layerCanvas.pipe(Layer.provide(PhotoCanvas.browser));
}
