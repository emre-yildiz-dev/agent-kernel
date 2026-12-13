/**
 * The receipt upload (AD-22, REQ-237, REQ-344, REQ-345, REQ-513): the photo seam's arithmetic, the update logic in a
 * Story, and the whole upload in a Play on `TestHost`: the real `FileDrop`, a fake file picker, a shrink on the
 * `TestClock` (a stub, or the real shrink over a fake `PhotoCanvas`), and `SendJob` through `ApiClient` to a fake
 * server. A Play mounts the upload inside a host that fills its slot `thread`, as the chat page does: a component that
 * places a slot cannot be a root.
 */
import { describe, expect, it, layer } from "@effect/vitest";
import { JobId } from "@kernel/domain/ids";
import { Effect, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay, HtmlScene, TestFiles } from "effect/ui/html/testing";
import { FileDrop, FileDropEvents } from "effect/ui/kit";
import { Locator, Story, TestHost } from "effect/ui/testing";
import {
  CheckPhoto,
  ImageUploadNoDeps,
  jpegName,
  kindOf,
  SendJob,
  UploadEvents,
  UploadMessage,
  UploadModel,
} from "../src/ui/imageUpload.js";
import {
  ACCEPTED_TYPES,
  fitWithin,
  MAX_UPLOAD_BYTES,
  PhotoCanvas,
  PhotoUnreadable,
  ShrinkPhoto,
  type Size,
  shortSideRefusal,
  withinUploadLimit,
} from "../src/ui/photo.js";
import { UUID7 } from "./fixtures.js";
import { fakeServer, json, type Seen } from "./support/fakeServer.js";
import { pngFile, sha256Hex } from "./support/png.js";

const photo = (name: string, type: string) => new File([new Uint8Array(16)], name, { type });

/**
 * A JPEG carrying a GPS position: SOI, then an APP1 `Exif` segment whose IFD0 points at a GPS IFD (tag 0x8825) holding
 * a latitude reference, then an end of image.
 */
const gpsJpeg = (): File => {
  const tiff = [
    ...[0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08], // big-endian TIFF header, IFD0 at 8
    ...[0x00, 0x01], // IFD0: one entry
    ...[0x88, 0x25, 0x00, 0x04, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x1a], // GPSInfo, LONG, -> 26
    ...[0x00, 0x00, 0x00, 0x00], // no next IFD
    ...[0x00, 0x01], // GPS IFD: one entry
    ...[0x00, 0x01, 0x00, 0x02, 0x00, 0x00, 0x00, 0x02, 0x4e, 0x00, 0x00, 0x00], // GPSLatitudeRef "N"
    ...[0x00, 0x00, 0x00, 0x00],
  ];
  const exif = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00, ...tiff];
  const length = exif.length + 2;
  const bytes = [0xff, 0xd8, 0xff, 0xe1, length >> 8, length & 0xff, ...exif, 0xff, 0xd9];
  return new File([new Uint8Array(bytes)], "IMG_GPS.jpg", { type: "image/jpeg" });
};

/** Whether `bytes` hold `needle` anywhere. */
const holds = (bytes: Uint8Array, needle: ReadonlyArray<number>): boolean =>
  bytes.some((_, i) => needle.every((byte, j) => bytes[i + j] === byte));

const sha256 = (blob: Blob) => Effect.promise(() => sha256Hex(blob));

const bytesOf = (blob: Blob) => Effect.promise(async () => new Uint8Array(await blob.arrayBuffer()));

describe("the photo seam", () => {
  it("fits the long side within 1,568 pixels, keeping the proportions and enlarging nothing", () => {
    expect(fitWithin(4000, 3000)).toEqual({ width: 1568, height: 1176 });
    expect(fitWithin(3024, 4032)).toEqual({ width: 1176, height: 1568 });
    expect(fitWithin(2000, 10)).toEqual({ width: 1568, height: 8 });
    expect(fitWithin(1568, 1000)).toEqual({ width: 1568, height: 1000 });
    expect(fitWithin(800, 600)).toEqual({ width: 800, height: 600 });
    expect(fitWithin(100000, 1)).toEqual({ width: 1568, height: 1 });
  });

  it("refuses a short side under 256 pixels after the shrink: narrow if no size within the limits holds its shape", () => {
    expect(shortSideRefusal(4000, 3000)).toBeUndefined();
    expect(shortSideRefusal(4000, 500)).toBe("narrow");
    expect(shortSideRefusal(500, 4000)).toBe("narrow");
    expect(shortSideRefusal(200, 300)).toBe("small");
    expect(shortSideRefusal(1000, 255)).toBe("small");
    // Long and narrow, though it needs no shrink: no size within 256 to 1,568 pixels holds 1,500 : 200.
    expect(shortSideRefusal(1500, 200)).toBe("narrow");
    expect(shortSideRefusal(200, 1500)).toBe("narrow");
    expect(shortSideRefusal(1000, 256)).toBeUndefined();
    // 3136 x 512 shrinks to 1568 x 256: exactly the smallest side, sent.
    expect(shortSideRefusal(3136, 512)).toBeUndefined();
    expect(shortSideRefusal(3136, 510)).toBe("narrow");
  });

  it("accepts JPEG and PNG only: WebP is refused", () => {
    expect(ACCEPTED_TYPES).toEqual(["image/jpeg", "image/png"]);
  });

  it("sends at most 3,000,000 bytes, MB being 1,000,000 bytes", () => {
    expect(MAX_UPLOAD_BYTES).toBe(3_000_000);
    expect(withinUploadLimit(3_000_000)).toBe(true);
    expect(withinUploadLimit(3_000_001)).toBe(false);
  });

  it("names a refused file in words and the sent JPEG by its chosen name", () => {
    expect(kindOf(photo("scan.pdf", "application/pdf"))).toBe("a PDF");
    expect(kindOf(photo("IMG_1.HEIC", ""))).toBe("a HEIC photo");
    expect(kindOf(photo("x.gif", "image/gif"))).toBe("of the type image/gif");
    expect(kindOf(photo("IMG_2.webp", "image/webp"))).toBe("a WebP image");
    expect(jpegName("IMG_4821.png")).toBe("IMG_4821.jpg");
    expect(jpegName("receipt")).toBe("receipt.jpg");
  });
});

describe("the upload's update", () => {
  it.effect("a picked photo is chosen first, and then shrinks", () =>
    Effect.gen(function* () {
      const file = photo("IMG_4821.png", "image/png");
      const s = yield* Story.make(ImageUploadNoDeps, {});
      s.send(UploadMessage.PickedPhoto({ file })).expectExact(CheckPhoto);
      expect(s.model).toEqual(UploadModel.Chosen({ name: "IMG_4821.png" }));
      s.resolve(CheckPhoto, UploadMessage.StartedShrinking({ file })).expectExact(ShrinkPhoto);
      expect(s.model).toEqual(UploadModel.Shrinking({ name: "IMG_4821.png" }));
      s.fail(ShrinkPhoto, new PhotoUnreadable());
      expect(s.model._tag).toBe("Refused");
    }),
  );
});

describe("the upload's rendered states", () => {
  it.effect("a picked photo is drawn chosen, then shrinking", () =>
    Effect.gen(function* () {
      const file = photo("IMG_4821.png", "image/png");
      const s = yield* HtmlScene.make(ImageUploadNoDeps, {});
      s.childEmit(FileDrop, FileDropEvents.Picked({ files: [file] }))
        .expectExact(CheckPhoto)
        .expect(Locator.attr("data-state", "chosen"))
        .toHaveText(/^Receipt chosen\s*IMG_4821\.png$/)
        .expect(Locator.attr("data-state", "shrinking"))
        .toBeAbsent()
        .resolve(CheckPhoto, UploadMessage.StartedShrinking({ file }))
        .expectExact(ShrinkPhoto)
        .expect(Locator.attr("data-state", "chosen"))
        .toBeAbsent()
        .expect(Locator.attr("data-state", "shrinking"))
        .toExist()
        .fail(ShrinkPhoto, new PhotoUnreadable());
    }),
  );
});

/** The test shrink: one second on the clock, then a JPEG of `size` bytes. Counts its runs. */
const shrinkTo = (size: number) => {
  const runs = { count: 0 };
  const layer = ShrinkPhoto.toLayer(() =>
    Effect.sleep("1 second").pipe(
      Effect.as(new Blob([new Uint8Array(size)], { type: "image/jpeg" })),
      Effect.tap(() =>
        Effect.sync(() => {
          runs.count += 1;
        }),
      ),
    ),
  );
  return { runs, layer };
};

const accepted = (seen: Seen) => (seen.path === "/api/inbox/job" ? json(200, { jobId: UUID7 }) : json(404, {}));

/**
 * The real shrink over a fake canvas: the photo decodes as `width` by `height`, encoding takes one second on the clock
 * and gives `bytes` bytes. Records each size it is asked to encode at.
 */
const canvasOf = (width: number, height: number, bytes = 400_000) => {
  const encoded: Array<Size> = [];
  /** What the fake encoder writes: a pattern no photo holds, so a test can tell its output from the chosen bytes. */
  const output = Uint8Array.from({ length: bytes }, (_, i) => (i * 13 + 5) % 256);
  const canvas = Layer.succeed(PhotoCanvas)({
    open: () =>
      Effect.succeed({
        width,
        height,
        encode: (size: Size) =>
          Effect.sleep("1 second").pipe(
            Effect.tap(() => Effect.sync(() => void encoded.push(size))),
            Effect.as(new Blob([output], { type: "image/jpeg" })),
          ),
      }),
  });
  return { encoded, output, canvas, layer: ShrinkPhoto.layerCanvas.pipe(Layer.provide(canvas)) };
};

const HostMessage = UiSchema.TaggedEnum({ SentJob: { jobId: JobId } });

/** A parent of the upload, as the chat page is: it fills the slot `thread` and passes `SentJob` on. */
const UploadHost = Html.component({
  name: "UploadHost",
  model: Schema.Null,
  message: HostMessage,
  events: UploadEvents,
}).make({
  init: () => null,
  update: { SentJob: ($, { jobId }) => $.emit(UploadEvents.SentJob({ jobId })) },
  view: (h) =>
    ImageUploadNoDeps(h, {
      key: "upload",
      props: {},
      slots: { thread: h.p.attr("data-test", "thread").children("The thread") },
      onEmit: { SentJob: ({ jobId }) => HostMessage.SentJob({ jobId }) },
    }),
});

const upload = (
  options: { size?: number; answer?: (seen: Seen) => Response; canvas?: ReturnType<typeof canvasOf> } = {},
) => {
  const server = fakeServer(options.answer ?? accepted, { delay: "1 second" });
  const shrink = shrinkTo(options.size ?? 1_200_000);
  const component = UploadHost.pipe(
    Component.provide(
      Layer.mergeAll(options.canvas?.layer ?? shrink.layer, SendJob.layer.pipe(Layer.provide(server.layer))),
    ),
  );
  return { server, shrink, component };
};

const addReceipt = HtmlLocator.role("button", { name: "Add a receipt" });
const state = (name: string) => Locator.attr("data-state", name);

/** Opens the picker and chooses `files` in it. */
const choose = (play: { click: (l: Locator.Locator) => Effect.Effect<void, unknown> }, files: ReadonlyArray<File>) =>
  Effect.gen(function* () {
    yield* play.click(addReceipt);
    yield* TestFiles.choose(files);
    yield* TestHost.settle;
  });

layer(TestFiles.layer.pipe(Layer.provideMerge(TestHost.layer())), { buildPerTest: true })("the upload", (it) => {
  it.effect("a JPEG goes chosen, shrinking, sending, sent, and leaves as the part `image` of the Job", () =>
    Effect.gen(function* () {
      const { server, shrink, component } = upload();
      const play = yield* HtmlPlay.make(component, {});
      yield* choose(play, [photo("IMG_4821.png", "image/png")]);
      yield* play.expect(state("shrinking")).toExist();
      yield* play.expect(addReceipt).toBeDisabled();
      expect(shrink.runs.count).toBe(0);

      yield* TestClock.adjust("1 second");
      yield* TestHost.settle;
      yield* play.expect(state("sending")).toExist();
      expect(shrink.runs.count).toBe(1);

      yield* TestClock.adjust("1 second");
      yield* TestHost.settle;
      yield* play.expect(state("sent")).toExist();
      yield* play.expect(Locator.text("Receipt sent")).toExist();
      expect(play.root.emitted).toEqual([UploadEvents.SentJob({ jobId: Schema.decodeSync(JobId)(UUID7) })]);

      expect(server.seen.map(({ method, path }) => `${method} ${path}`)).toEqual(["POST /api/inbox/job"]);
      const body = server.seen[0]?.body;
      expect(body?._tag).toBe("FormData");
      const image = body?._tag === "FormData" ? body.formData.get("image") : null;
      expect(image instanceof File && [image.name, image.type, image.size]).toEqual([
        "IMG_4821.jpg",
        "image/jpeg",
        1_200_000,
      ]);
      yield* play.expect(addReceipt).toBeDisabled(false);
    }),
  );

  it.effect("a PDF is refused on its message, naming the accepted types; nothing runs", () =>
    Effect.gen(function* () {
      const { server, shrink, component } = upload();
      const play = yield* HtmlPlay.make(component, {});
      yield* choose(play, [photo("invoice.pdf", "application/pdf")]);
      yield* play
        .expect(HtmlLocator.role("alert"))
        .toHaveText(/^Not sent: this file is a PDF\s*A receipt is sent as a photo or an image: JPEG or PNG\./);
      yield* play.expect(HtmlLocator.role("button", { name: "Choose another file" })).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Remove" })).toExist();
      yield* TestClock.adjust("1 minute");
      yield* TestHost.settle;
      expect(shrink.runs.count).toBe(0);
      expect(server.seen).toEqual([]);
    }),
  );

  it.effect("two files at once: one receipt at a time", () =>
    Effect.gen(function* () {
      const { server, component } = upload();
      const play = yield* HtmlPlay.make(component, {});
      yield* choose(play, [photo("a.jpg", "image/jpeg"), photo("b.jpg", "image/jpeg")]);
      yield* play.expect(HtmlLocator.role("alert")).toHaveText(/^Not sent: one receipt at a time/);
      expect(server.seen).toEqual([]);
    }),
  );

  it.effect("still over 3,000,000 bytes after shrinking: not sent, and what to do", () =>
    Effect.gen(function* () {
      const { server, component } = upload({ size: 3_000_001 });
      const play = yield* HtmlPlay.make(component, {});
      yield* choose(play, [photo("IMG_1.png", "image/png")]);
      yield* TestClock.adjust("1 minute");
      yield* TestHost.settle;
      yield* play
        .expect(HtmlLocator.role("alert"))
        .toHaveText(/^Not sent: the photo is larger than 3 MB.*Take the photo again/);
      expect(server.seen).toEqual([]);
    }),
  );

  it.effect("exactly 3,000,000 bytes is sent", () =>
    Effect.gen(function* () {
      const { server, component } = upload({ size: 3_000_000 });
      const play = yield* HtmlPlay.make(component, {});
      yield* choose(play, [photo("IMG_1.jpg", "image/jpeg")]);
      yield* TestClock.adjust("1 minute");
      yield* TestHost.settle;
      yield* play.expect(state("sent")).toExist();
      expect(server.seen.length).toBe(1);
    }),
  );

  for (const [status, tag, words] of [
    [415, "ImageTypeRefused", /^Not sent: the server refused this type of file/],
    [413, "ImageTooLarge", /^Not sent: the photo is larger than 3 MB/],
    [
      422,
      "ImageDimensionsRefused",
      /^Not sent: the server refused the photo's size in pixels\s*Each side must be between 256 and 1\.568 pixels\./,
    ],
  ] as const) {
    it.effect(`a ${status} from the server is shown on the message`, () =>
      Effect.gen(function* () {
        const { component } = upload({ answer: () => json(status, { _tag: tag }) });
        const play = yield* HtmlPlay.make(component, {});
        yield* choose(play, [photo("IMG_1.jpg", "image/jpeg")]);
        yield* TestClock.adjust("1 minute");
        yield* TestHost.settle;
        yield* play.expect(HtmlLocator.role("alert")).toHaveText(words);
        expect(play.root.emitted).toEqual([]);
      }),
    );
  }

  it.effect("a server error leaves the photo not sent, and says so", () =>
    Effect.gen(function* () {
      const { component } = upload({ answer: () => new Response("boom", { status: 500 }) });
      const play = yield* HtmlPlay.make(component, {});
      yield* choose(play, [photo("IMG_1.jpg", "image/jpeg")]);
      yield* TestClock.adjust("1 minute");
      yield* TestHost.settle;
      yield* play.expect(HtmlLocator.role("alert")).toHaveText(/^Not sent/);
    }),
  );

  it.effect("a WebP image is refused on its message as a type; nothing runs", () =>
    Effect.gen(function* () {
      const { server, shrink, component } = upload();
      const play = yield* HtmlPlay.make(component, {});
      yield* choose(play, [photo("IMG_2.webp", "image/webp")]);
      yield* play.expect(HtmlLocator.role("alert")).toHaveText(/^Not sent: this file is a WebP image\s*A receipt/);
      yield* TestClock.adjust("1 minute");
      yield* TestHost.settle;
      expect(shrink.runs.count).toBe(0);
      expect(server.seen).toEqual([]);
    }),
  );

  it.effect("the real shrink: a 4,000 x 3,000 PNG is encoded at 1,568 x 1,176 and sent as a JPEG named *.jpg", () =>
    Effect.gen(function* () {
      const canvas = canvasOf(4000, 3000);
      const { server, component } = upload({ canvas });
      const play = yield* HtmlPlay.make(component, {});
      yield* choose(play, [pngFile("IMG_4821.png", 4000, 3000)]);
      yield* TestClock.adjust("1 minute");
      yield* TestHost.settle;
      yield* play.expect(state("sent")).toExist();
      expect(canvas.encoded).toEqual([{ width: 1568, height: 1176 }]);
      expect(server.seen.map(({ method, path }) => `${method} ${path}`)).toEqual(["POST /api/inbox/job"]);
      const body = server.seen[0]?.body;
      const image = body?._tag === "FormData" ? body.formData.get("image") : null;
      expect(image instanceof File && [image.name, image.type, image.size]).toEqual([
        "IMG_4821.jpg",
        "image/jpeg",
        400_000,
      ]);
    }),
  );

  for (const [width, height, words] of [
    [
      4000,
      500,
      /^Not sent: the photo is too long and narrow\s*The receipt would be too small to read\. Take a closer photo of the receipt\./,
    ],
    [
      200,
      300,
      /^Not sent: the photo is too small\s*It has too few pixels to read the receipt\. Send the photo at full size, or take a new photo of the receipt\./,
    ],
  ] as const) {
    it.effect(`a ${width} x ${height} photo is refused before it is encoded; no request`, () =>
      Effect.gen(function* () {
        const canvas = canvasOf(width, height);
        const { server, component } = upload({ canvas });
        const play = yield* HtmlPlay.make(component, {});
        yield* choose(play, [photo("IMG_9.jpg", "image/jpeg")]);
        yield* TestClock.adjust("1 minute");
        yield* TestHost.settle;
        yield* play.expect(HtmlLocator.role("alert")).toHaveText(words);
        yield* play.expect(HtmlLocator.role("button", { name: "Choose another photo" })).toExist();
        expect(canvas.encoded).toEqual([]);
        expect(server.seen).toEqual([]);
        expect(play.root.emitted).toEqual([]);
      }),
    );
  }

  it.effect("a refused message: Remove clears it; Choose another photo opens the picker and sends the new photo", () =>
    Effect.gen(function* () {
      const { server, component } = upload();
      const play = yield* HtmlPlay.make(component, {});
      yield* choose(play, [photo("scan.pdf", "application/pdf")]);
      yield* play.expect(HtmlLocator.role("alert")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Remove" }));
      yield* play.expect(HtmlLocator.role("alert")).toBeAbsent();
      yield* play.expect(Locator.attr("data-test", "thread")).toHaveText("The thread");

      yield* choose(play, [photo("scan.pdf", "application/pdf")]);
      yield* play.click(HtmlLocator.role("button", { name: "Choose another file" }));
      yield* TestFiles.choose([photo("IMG_10.jpg", "image/jpeg")]);
      yield* TestHost.settle;
      yield* play.expect(HtmlLocator.role("alert")).toBeAbsent();
      yield* play.expect(state("shrinking")).toExist();
      expect(server.seen).toEqual([]);
    }),
  );

  it.effect("a file dragged over the window draws the veil", () =>
    Effect.gen(function* () {
      const { component } = upload();
      const play = yield* HtmlPlay.make(component, {});
      yield* play.expect(Locator.className("drop-veil")).toBeAbsent();
      yield* play.fire(Locator.className("upload"), "dragenter");
      yield* play.expect(Locator.className("drop-veil")).toHaveText("Drop the receipt to send it");
      yield* play.fire(Locator.className("upload"), "dragleave");
      yield* play.expect(Locator.className("drop-veil")).toBeAbsent();
    }),
  );

  it.effect("REQ-549: a PNG within the limits leaves unchanged, byte for byte, with no shrinking state", () =>
    Effect.gen(function* () {
      const canvas = canvasOf(328, 867);
      const { server, component } = upload({ canvas });
      const play = yield* HtmlPlay.make(component, {});
      const file = pngFile("S32-000001.png", 328, 867);
      yield* choose(play, [file]);
      yield* play.expect(state("shrinking")).toBeAbsent();
      yield* play.expect(state("sending")).toExist();
      yield* TestClock.adjust("1 minute");
      yield* TestHost.settle;
      yield* play.expect(state("sent")).toExist();
      expect(canvas.encoded).toEqual([]);
      const body = server.seen[0]?.body;
      const image = body?._tag === "FormData" ? body.formData.get("image") : null;
      expect(image instanceof File && [image.name, image.type, image.size]).toEqual([
        "S32-000001.png",
        "image/png",
        file.size,
      ]);
      if (!(image instanceof File)) return;
      expect(yield* sha256(image)).toBe(yield* sha256(file));
    }),
  );

  it.effect("a 1,280 x 960 JPEG with a GPS position is re-encoded at its size; the sent bytes hold no metadata", () =>
    Effect.gen(function* () {
      const canvas = canvasOf(1280, 960);
      const { server, component } = upload({ canvas });
      const play = yield* HtmlPlay.make(component, {});
      const file = gpsJpeg();
      const original = new Uint8Array(yield* Effect.promise(() => file.arrayBuffer()));
      const exifMarker = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00];
      const gpsTag = [0x88, 0x25];
      expect([holds(original, exifMarker), holds(original, gpsTag)]).toEqual([true, true]);
      yield* choose(play, [file]);
      yield* play.expect(state("shrinking")).toExist();
      yield* TestClock.adjust("1 minute");
      yield* TestHost.settle;
      yield* play.expect(state("sent")).toExist();
      expect(canvas.encoded).toEqual([{ width: 1280, height: 960 }]);
      const body = server.seen[0]?.body;
      const image = body?._tag === "FormData" ? body.formData.get("image") : null;
      expect(image instanceof File && [image.name, image.type]).toEqual(["IMG_GPS.jpg", "image/jpeg"]);
      if (!(image instanceof File)) return;
      const sent = yield* bytesOf(image);
      // The part is the encoder's output itself, and it holds neither the Exif segment nor the GPS tag.
      expect(sent).toEqual(canvas.output);
      expect([holds(sent, exifMarker), holds(sent, gpsTag)]).toEqual([false, false]);
    }),
  );

  for (const [width, height, words] of [
    [1500, 200, /^Not sent: the photo is too long and narrow/],
    [200, 300, /^Not sent: the photo is too small/],
  ] as const) {
    it.effect(`a ${width} x ${height} PNG that needs no shrink is still refused; no request`, () =>
      Effect.gen(function* () {
        const canvas = canvasOf(width, height);
        const { server, component } = upload({ canvas });
        const play = yield* HtmlPlay.make(component, {});
        yield* choose(play, [pngFile("IMG_9.png", width, height)]);
        yield* TestClock.adjust("1 minute");
        yield* TestHost.settle;
        yield* play.expect(HtmlLocator.role("alert")).toHaveText(words);
        expect(canvas.encoded).toEqual([]);
        expect(server.seen).toEqual([]);
      }),
    );
  }

  /** The part `image` the server received, if any. */
  const sentPart = (seen: ReadonlyArray<Seen>): File | null => {
    const body = seen[0]?.body;
    const image = body?._tag === "FormData" ? body.formData.get("image") : null;
    return image instanceof File ? image : null;
  };

  /** Chooses `file`, lets the check, the shrink and the request run, and returns what was sent. */
  const sendOne = (file: File, canvas: ReturnType<typeof canvasOf>) =>
    Effect.gen(function* () {
      const { server, component } = upload({ canvas });
      const play = yield* HtmlPlay.make(component, {});
      yield* choose(play, [file]);
      yield* TestClock.adjust("1 minute");
      yield* TestHost.settle;
      return { play, server, image: sentPart(server.seen) };
    });

  for (const [width, height] of [
    [256, 1568],
    [1568, 256],
    [256, 256],
    [1568, 1568],
  ] as const) {
    it.effect(`a ${width} x ${height} PNG, on the limits, is sent as it is`, () =>
      Effect.gen(function* () {
        const canvas = canvasOf(width, height);
        const file = pngFile("edge.png", width, height);
        const { image } = yield* sendOne(file, canvas);
        expect(canvas.encoded).toEqual([]);
        expect(image?.type).toBe("image/png");
        if (image === null) return;
        expect(yield* sha256(image)).toBe(yield* sha256(file));
      }),
    );
  }

  for (const [width, height, words] of [
    [255, 1000, /^Not sent: the photo is too small/],
    [255, 1568, /^Not sent: the photo is too long and narrow/],
  ] as const) {
    it.effect(`a ${width} x ${height} PNG, one pixel under, is refused as the rule says`, () =>
      Effect.gen(function* () {
        const canvas = canvasOf(width, height);
        const { play, server } = yield* sendOne(pngFile("edge.png", width, height), canvas);
        yield* play.expect(HtmlLocator.role("alert")).toHaveText(words);
        expect(canvas.encoded).toEqual([]);
        expect(server.seen).toEqual([]);
      }),
    );
  }

  it.effect("a 1,569 x 1,000 PNG, one pixel over, is shrunk to 1,568 x 999 and re-encoded", () =>
    Effect.gen(function* () {
      const canvas = canvasOf(1569, 1000);
      const { image } = yield* sendOne(pngFile("over.png", 1569, 1000), canvas);
      expect(canvas.encoded).toEqual([{ width: 1568, height: 999 }]);
      expect([image?.name, image?.type]).toEqual(["over.jpg", "image/jpeg"]);
      if (image === null) return;
      expect(yield* bytesOf(image)).toEqual(canvas.output);
    }),
  );

  it.effect("a PNG over 3,000,000 bytes with its sides in range is re-encoded", () =>
    Effect.gen(function* () {
      const canvas = canvasOf(1000, 800);
      const file = pngFile("big.png", 1000, 800, { extra: 3_000_000 });
      expect(file.size).toBeGreaterThan(3_000_000);
      const { image } = yield* sendOne(file, canvas);
      expect(canvas.encoded).toEqual([{ width: 1000, height: 800 }]);
      expect([image?.name, image?.type]).toEqual(["big.jpg", "image/jpeg"]);
    }),
  );

  it.effect("a .png file of the type image/png that holds JPEG bytes is re-encoded", () =>
    Effect.gen(function* () {
      const canvas = canvasOf(1280, 960);
      const jpeg = gpsJpeg();
      const file = new File([yield* bytesOf(jpeg)], "looks.png", { type: "image/png" });
      const { image } = yield* sendOne(file, canvas);
      expect(canvas.encoded).toEqual([{ width: 1280, height: 960 }]);
      expect([image?.name, image?.type]).toEqual(["looks.jpg", "image/jpeg"]);
    }),
  );

  it.effect(
    "a .jpg file of the type image/jpeg that holds a fitting PNG goes out as it is, as image/png named .png",
    () =>
      Effect.gen(function* () {
        const canvas = canvasOf(328, 867);
        const file = pngFile("looks.jpg", 328, 867, { type: "image/jpeg" });
        const { image } = yield* sendOne(file, canvas);
        expect(canvas.encoded).toEqual([]);
        expect([image?.name, image?.type]).toEqual(["looks.png", "image/png"]);
        if (image === null) return;
        expect(yield* sha256(image)).toBe(yield* sha256(file));
      }),
  );
});
