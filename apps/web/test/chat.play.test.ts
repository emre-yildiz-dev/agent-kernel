/**
 * The employee chat on `TestHost` (story 32, REQ-241, REQ-243, REQ-245, REQ-344, REQ-345, REQ-513, REQ-549): the real
 * `ChatPage`, its real queries and Commands, the real shrink over a fake `PhotoCanvas`, and `ApiClient` over a
 * scripted server. Nothing between the page and the `HttpClient` is a test double but the canvas.
 */
import { describe, expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { Component } from "effect/ui";
import { HtmlLocator, HtmlPlay, TestFiles } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { JobsQuery, ReceiptImage } from "../src/page/chat/jobs.js";
import { ChatPageNoDeps } from "../src/page/chat.js";
import { AnswerQuery, QuestionCostQuery, SendQuestion } from "../src/question/answer.js";
import type { Connection } from "../src/refresh.js";
import { RefetchExports } from "../src/refresh.js";
import { SendJob } from "../src/ui/imageUpload.js";
import { PhotoCanvas, ShrinkPhoto, type Size } from "../src/ui/photo.js";
import { acceptedRow, type ChatServer, handedOffRow, makeChatServer } from "./support/chatServer.js";
import { pngFile, sha256Hex } from "./support/png.js";

/** A canvas on which every photo decodes as `width` by `height`. Records each size it encodes at. */
const canvasOf = (width: number, height: number) => {
  const encoded: Array<Size> = [];
  const layer = Layer.succeed(PhotoCanvas)({
    open: () =>
      Effect.succeed({
        width,
        height,
        encode: (size: Size) =>
          Effect.sync(() => {
            encoded.push(size);
            return new Blob([new Uint8Array(400_000)], { type: "image/jpeg" });
          }),
      }),
  });
  return { encoded, layer };
};

const pageOver = (server: ChatServer, canvas: Layer.Layer<PhotoCanvas> = canvasOf(4000, 3000).layer) =>
  ChatPageNoDeps.pipe(
    Component.provide(
      Layer.mergeAll(
        JobsQuery.layer,
        ReceiptImage.layer,
        ShrinkPhoto.layerCanvas.pipe(Layer.provide(canvas)),
        SendJob.layer,
        AnswerQuery.layer,
        QuestionCostQuery.layer,
        SendQuestion.layer,
        RefetchExports.layer,
      ).pipe(Layer.provide(server.layer)),
    ),
  );

const mount = (server: ChatServer, options: { canvas?: Layer.Layer<PhotoCanvas>; connection?: Connection } = {}) =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(pageOver(server, options.canvas), {
      connection: options.connection ?? "Live",
    });
    yield* TestHost.settle;
    return play;
  });

type Play = Effect.Success<ReturnType<typeof mount>>;

const addReceipt = HtmlLocator.role("button", { name: "Add a receipt" });
const card = (name: string) => Locator.attr("data-card", name);
const sent = Locator.text("Receipt sent");

/** Opens the picker, chooses `file`, and lets the shrink and the request run. */
const send = (play: Play, file: File) =>
  Effect.gen(function* () {
    yield* play.click(addReceipt);
    yield* TestFiles.choose([file]);
    yield* TestHost.settle;
    yield* TestClock.adjust("1 minute");
    yield* TestHost.settle;
  });

/** A real 4,000 x 3,000 PNG header by default, so the size rule sends it to the shrink; else a file of `type`. */
const photo = (name = "IMG_4821.png", type = "image/png") =>
  type === "image/png" ? pngFile(name, 4000, 3000) : new File([new Uint8Array(16)], name, { type });

/** The hour and minute of `iso` in this machine's time zone, written independently of the page's formatter. */
const localHhMm = (iso: string): string => {
  const date = new Date(iso);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
};

layer(TestFiles.layer.pipe(Layer.provideMerge(TestHost.layer())), { buildPerTest: true })("the employee chat", (it) => {
  describe("send and read (REQ-245, REQ-344, REQ-241)", () => {
    it.effect("the thread draws the export in time order; a sent photo leaves once and its job joins the thread", () =>
      Effect.gen(function* () {
        // The export sends the newer row first: the thread orders by time.
        const server = makeChatServer({ rows: [handedOffRow, acceptedRow] });
        const canvas = canvasOf(4000, 3000);
        const play = yield* mount(server, { canvas: canvas.layer });

        const decision = card("decision");
        yield* play.expect(decision).toHaveAttribute("data-tone", "accept");
        yield* play
          .expect(decision)
          .toHaveText(
            /^Accepted\s*₺385,50 with Boğaz Taksi on 7 December is local transport within clause 4\.1\.\s*Provisional until the payment run\.$/,
          );
        yield* play.expect(card("hand-off")).toHaveAttribute("data-tone", "person");
        yield* play
          .expect(card("hand-off"))
          .toHaveText(/^With a person\s*This receipt could not be decided automatically\./);
        yield* play.expect(sent).toHaveCount(2);
        yield* play
          .expect(Locator.inside(Locator.className("msg-out"), Locator.text(localHhMm(acceptedRow.at as string))))
          .toExist();

        // In time order: the accepted job's message and card come before the hand-off's.
        const thread = play.root.get(Locator.className("thread")) as TestHost.TestElement;
        const order = (element: TestHost.TestElement): Array<string> =>
          element.children.flatMap((child) =>
            child._tag !== "Element"
              ? []
              : [
                  ...(child.attrs["data-card"] !== undefined ? [String(child.attrs["data-card"])] : []),
                  ...(child.attrs["data-job"] !== undefined ? [`sent ${String(child.attrs["data-job"])}`] : []),
                  ...order(child),
                ],
          );
        expect(order(thread)).toEqual([
          `sent ${acceptedRow.jobId}`,
          "decision",
          `sent ${handedOffRow.jobId}`,
          "hand-off",
        ]);
        yield* play.expect(Locator.className("thread-day")).toHaveCount(2);
        // Mockup 01's words: the weekday, the day and the month, no year.
        const days = play.root.all(Locator.className("thread-day")).map((day) => Locator.textOf(day));
        expect(days.every((day) => /^(Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day \d{1,2} December$/.test(day))).toBe(true);

        // The thumbnail is the stored image, read by its id.
        yield* play.expect(HtmlLocator.role("img", { name: "The receipt as sent" })).toHaveCount(2);

        yield* send(play, photo());
        // REQ-344: drawn at 1,568 x 1,176 and sent as the part `image`, a JPEG named *.jpg.
        expect(canvas.encoded).toEqual([{ width: 1568, height: 1176 }]);
        expect(server.state.images.map((image) => [image.name, image.type])).toEqual([["IMG_4821.jpg", "image/jpeg"]]);

        // The new job joins the thread after the refetch, with one "Received" card, and "Receipt sent" once.
        yield* play.expect(card("job-status")).toHaveCount(1);
        yield* play.expect(card("job-status")).toHaveText(/^Received/);
        yield* play.expect(sent).toHaveCount(3);
        yield* play.expect(Locator.attr("data-state", "sent")).toBeAbsent();

        // REQ-241: one POST, to the Job endpoint; reads only of jobs and images.
        expect(server.state.requests.filter((request) => request.startsWith("POST "))).toEqual(["POST /api/inbox/job"]);
        expect(
          server.state.requests.filter(
            (request) =>
              request !== "POST /api/inbox/job" &&
              request !== "GET /api/exports/jobs" &&
              !request.startsWith("GET /api/exports/images/"),
          ),
        ).toEqual([]);
        expect(server.state.requests.filter((request) => request === "GET /api/exports/jobs").length).toBe(2);
      }),
    );

    it.effect("REQ-549: a 328 x 867 PNG is posted once, as it is: the sent part's SHA-256 is the file's", () =>
      Effect.gen(function* () {
        const server = makeChatServer({ rows: [acceptedRow] });
        const canvas = canvasOf(328, 867);
        const play = yield* mount(server, { canvas: canvas.layer });
        const file = pngFile("S32B-000001.png", 328, 867);
        yield* send(play, file);
        expect(server.state.requests.filter((request) => request.startsWith("POST "))).toEqual(["POST /api/inbox/job"]);
        expect(canvas.encoded).toEqual([]);
        expect(server.state.images.map((image) => [image.name, image.type])).toEqual([
          ["S32B-000001.png", "image/png"],
        ]);
        const [image] = server.state.images;
        if (image === undefined) return;
        expect(yield* Effect.promise(() => sha256Hex(image))).toBe(yield* Effect.promise(() => sha256Hex(file)));
        yield* play.expect(card("job-status")).toHaveCount(1);
      }),
    );

    it.effect("an image that cannot be read draws the empty thumb", () =>
      Effect.gen(function* () {
        const server = makeChatServer({ rows: [acceptedRow], imagesFail: true });
        const play = yield* mount(server);
        yield* play.expect(sent).toHaveCount(1);
        yield* play.expect(Locator.className("receipt--thumb")).toHaveCount(1);
        yield* play.expect(HtmlLocator.role("img")).toBeAbsent();
      }),
    );
  });

  describe("refused (REQ-345, REQ-513)", () => {
    for (const [status, tag, words] of [
      [415, "ImageTypeRefused", /^Not sent: the server refused this type of file/],
      [413, "ImageTooLarge", /^Not sent: the photo is larger than 3 MB/],
      [422, "ImageDimensionsRefused", /^Not sent: the server refused the photo's size in pixels/],
    ] as const) {
      it.effect(`the server's ${status}: not sent, on the receipt's message; no new job in the thread`, () =>
        Effect.gen(function* () {
          const server = makeChatServer({ rows: [acceptedRow], refuse: { status, tag } });
          const play = yield* mount(server);
          yield* send(play, photo());
          yield* play.expect(HtmlLocator.role("alert")).toHaveText(words);
          yield* play.expect(sent).toHaveCount(1);
          yield* play.expect(card("job-status")).toBeAbsent();
          expect(server.state.requests.filter((request) => request.startsWith("POST "))).toEqual([
            "POST /api/inbox/job",
          ]);
        }),
      );
    }

    for (const [width, height, words] of [
      [4000, 500, /^Not sent: the photo is too long and narrow/],
      [200, 300, /^Not sent: the photo is too small/],
    ] as const) {
      it.effect(`a ${width} x ${height} photo is refused in the chat; no request`, () =>
        Effect.gen(function* () {
          const server = makeChatServer();
          const play = yield* mount(server, { canvas: canvasOf(width, height).layer });
          yield* send(play, photo("IMG_9.jpg", "image/jpeg"));
          yield* play.expect(HtmlLocator.role("alert")).toHaveText(words);
          expect(server.state.requests.filter((request) => request.startsWith("POST "))).toEqual([]);
        }),
      );
    }
  });

  describe("states and layout (REQ-243)", () => {
    it.effect("loading: skeleton cards while the export is fetched, the composer usable", () =>
      Effect.gen(function* () {
        const server = makeChatServer({ rows: [acceptedRow], slow: new Set(["GET /api/exports/jobs"]) });
        const play = yield* mount(server);
        yield* play.expect(HtmlLocator.role("status", { name: "Loading your receipts" })).toExist();
        yield* play.expect(Locator.className("skeleton")).toHaveCount(7);
        yield* play.expect(addReceipt).toBeDisabled(false);
        yield* TestClock.adjust("1 second");
        yield* TestHost.settle;
        yield* play.expect(Locator.className("skeleton")).toBeAbsent();
        yield* play.expect(card("decision")).toExist();
      }),
    );

    it.effect("empty: one icon, what will appear and what makes it appear", () =>
      Effect.gen(function* () {
        const play = yield* mount(makeChatServer());
        yield* play.expect(HtmlLocator.role("heading", { name: "No receipts yet" })).toExist();
        yield* play
          .expect(Locator.inside(Locator.className("empty"), Locator.tag("p")))
          .toHaveText("Add a photo of a receipt. The answer arrives here, usually within seconds.");
      }),
    );

    it.effect("could not load: a reject banner with Try again, which fetches the export again", () =>
      Effect.gen(function* () {
        const server = makeChatServer({ rows: [acceptedRow], jobsFail: true });
        const play = yield* mount(server);
        yield* play.expect(HtmlLocator.role("alert")).toHaveText(/^Your receipts could not be loaded\./);
        server.state.jobsFail = false;
        yield* play.click(HtmlLocator.role("button", { name: "Try again" }));
        yield* TestHost.settle;
        yield* play.expect(HtmlLocator.role("alert")).toBeAbsent();
        yield* play.expect(card("decision")).toExist();
      }),
    );

    it.effect("a job sent on the current local day is under the divider Today", () =>
      Effect.gen(function* () {
        const play = yield* mount(makeChatServer({ rows: [{ ...acceptedRow, at: new Date().toISOString() }] }));
        yield* play.expect(Locator.className("thread-day")).toHaveText("Today");
      }),
    );

    for (const [name, initial] of [
      ["loading", { slow: new Set(["GET /api/exports/jobs"]) }],
      ["could not load", { jobsFail: true }],
      ["empty", {}],
    ] as const) {
      it.effect(`updates lost while ${name}: the person banner is drawn too`, () =>
        Effect.gen(function* () {
          const play = yield* mount(makeChatServer(initial), { connection: "Offline" });
          yield* play
            .expect(Locator.attr("data-tone", "person"))
            .toHaveText("Live updates stopped. Reconnecting. New answers appear when the connection returns.");
        }),
      );
    }

    it.effect("updates lost: a person banner at the top of the thread; the thread stays", () =>
      Effect.gen(function* () {
        const play = yield* mount(makeChatServer({ rows: [acceptedRow] }), { connection: "Reconnecting" });
        yield* play
          .expect(Locator.attr("data-tone", "person"))
          .toHaveText("Live updates stopped. Reconnecting. New answers appear when the connection returns.");
        yield* play.expect(card("decision")).toExist();
      }),
    );

    it.effect("live: no banner", () =>
      Effect.gen(function* () {
        const play = yield* mount(makeChatServer({ rows: [acceptedRow] }));
        yield* play.expect(Locator.className("banner")).toBeAbsent();
      }),
    );

    it.effect("drag: a veil over the thread while a file is dragged over the window", () =>
      Effect.gen(function* () {
        const play = yield* mount(makeChatServer({ rows: [acceptedRow] }));
        yield* play.fire(Locator.className("upload"), "dragenter");
        yield* play.expect(Locator.className("drop-veil")).toHaveText("Drop the receipt to send it");
      }),
    );

    it.effect("regions in mockup 01's order: the thread, then the composer with Add a receipt and its hint", () =>
      Effect.gen(function* () {
        const play = yield* mount(makeChatServer({ rows: [acceptedRow] }));
        const root = play.root.get(Locator.className("upload")) as TestHost.TestElement;
        const classes = root.children.flatMap((child) => (child._tag === "Element" ? [child.attrs.class] : []));
        expect(classes).toEqual(["thread", "composer"]);
        yield* play.expect(HtmlLocator.role("heading", { name: "Chat" })).toExist();
        yield* play
          .expect(Locator.inside(Locator.className("composer"), Locator.className("composer-hint")))
          .toHaveText(
            "Drop a photo anywhere in this window to send a receipt: JPEG or PNG. Each question is answered on its own, from your own receipts.",
          );
        yield* play.expect(Locator.inside(Locator.className("composer"), addReceipt)).toExist();
      }),
    );
  });
});
