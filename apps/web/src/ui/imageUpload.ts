/**
 * The receipt upload (stories 31 and 32, AD-22, REQ-237, REQ-344, REQ-345, REQ-513, REQ-549): kit `FileDrop`
 * accepting one JPEG or PNG. A chosen photo is sent at once and its message goes through four states without a tap:
 * chosen, shrinking, sending, sent (EXPERIENCE.md, "Uploading"). A PNG already within the Inbox's limits skips
 * shrinking and is sent as it is, byte for byte, with whatever chunks it holds; every other photo is re-encoded as
 * JPEG, which drops its metadata (AD-22 rule 4, `photo.ts`). A refused file is said on its own message, with "Choose
 * another photo" (a second trigger of the same `FileDrop`) and "Remove", and starts no job. The job leaves through
 * `ApiClient` as the `Job` endpoint's multipart part `image`.
 *
 * The component is the screen's drop zone (mockup 01): the `FileDrop` root holds the thread, whose content the parent
 * passes in the slot `thread`, the upload's own message under it, the drop veil while a file is dragged over, and the
 * composer at the foot. The parent sets `inThread` once its export holds the sent job, so "Receipt sent" is drawn
 * once: by the thread.
 *
 * A `File` never enters the Model: messages carry it to the Commands, and the Model keeps its name.
 */
import { ImageDimensionsRefused, ImageTooLarge, ImageTypeRefused } from "@kernel/domain/errors";
import { JobId } from "@kernel/domain/ids";
import { Effect, Layer, Schema } from "effect";
import { Command, Component, UiSchema, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import { FileDrop } from "effect/ui/kit";
import { ApiClient } from "../api/client.js";
import { Failure, projectFailure, settleCommand } from "../api/failure.js";
import {
  ACCEPTED_TYPES,
  type PhotoTooNarrow,
  type PhotoTooSmall,
  type PhotoUnreadable,
  ShrinkPhoto,
  sendsUnchanged,
  withinUploadLimit,
} from "./photo.js";

// MODEL

/** Why a photo was not sent. */
export const Refusal = UiSchema.TaggedEnum({
  /** Not a JPEG or PNG; `kind` says what it was, in words. */
  WrongType: { kind: Schema.String },
  TooMany: {},
  /** Over 3,000,000 bytes after shrinking. */
  TooLarge: {},
  Unreadable: {},
  /** Its short side would fall under 256 pixels after shrinking: too long and narrow. */
  TooNarrow: {},
  /** Its short side is under 256 pixels without any shrink: too small. */
  TooSmall: {},
  /** The server refused the type (415). */
  RefusedType: {},
  /** The server refused the size (413). */
  RefusedSize: {},
  /** The server refused a side outside 256 to 1,568 pixels (422). */
  RefusedDimensions: {},
  /** The request did not reach the server, or its answer was not one the API declares. */
  NotSent: { failure: Failure },
});
export type Refusal = typeof Refusal.Type;

export const UploadModel = UiSchema.TaggedEnum({
  Idle: {},
  Chosen: { name: Schema.String },
  Shrinking: { name: Schema.String },
  Sending: { name: Schema.String },
  Sent: { name: Schema.String, jobId: JobId },
  Refused: { name: Schema.NullOr(Schema.String), refusal: Refusal },
});
export type UploadModel = typeof UploadModel.Type;

const PhotoFile = Schema.instanceOf(File);

/** The type a photo leaves as. */
const SentType = Schema.Literals(["image/jpeg", "image/png"]);

export const UploadMessage = UiSchema.TaggedEnum({
  PickedPhoto: { file: PhotoFile },
  RejectedFiles: { kind: Schema.NullOr(Schema.String) },
  StartedShrinking: { file: PhotoFile },
  /** The photo to send: re-encoded as JPEG, or a fitting PNG as it is. */
  PreparedPhoto: { name: Schema.String, photo: Schema.instanceOf(Blob), type: SentType },
  FailedShrinkPhoto: { refusal: Refusal },
  SucceededSendJob: { jobId: JobId },
  FailedSendJob: { refusal: Refusal },
  ClickedRemove: {},
});
export type UploadMessage = typeof UploadMessage.Type;

export const UploadEvents = UiSchema.TaggedEnum({ SentJob: { jobId: JobId } });

// COMMANDS

/**
 * Decides, after the render that shows the photo chosen, how it leaves (REQ-549): a PNG within the Inbox's limits, read
 * from its header, goes straight to sending as it is, with no shrinking state; any other photo moves on to shrinking.
 * It waits one turn first, so the chosen state is drawn.
 */
export const CheckPhoto = Command.make("@kernel/web/CheckPhoto", { args: { file: PhotoFile } }, ({ file }) =>
  Effect.yieldNow.pipe(
    Effect.andThen(sendsUnchanged(file)),
    Effect.map((unchanged) =>
      unchanged
        ? UploadMessage.PreparedPhoto({ name: file.name, photo: file, type: "image/png" })
        : UploadMessage.StartedShrinking({ file }),
    ),
  ),
);

/** The sent photo's file name: the chosen name with the extension of its type, `.jpg` once re-encoded. */
export const jpegName = (name: string): string => `${name.replace(/\.[^./]*$/, "") || "receipt"}.jpg`;
const pngName = (name: string): string => `${name.replace(/\.[^./]*$/, "") || "receipt"}.png`;

/** Sends the photo as a `Job`: one multipart part named `image`, its bytes as they are. */
export class SendJob extends Command.Service<SendJob>()("@kernel/web/SendJob", {
  args: { name: Schema.String, photo: Schema.instanceOf(Blob), type: SentType },
  success: UploadMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient;
      return ({ name, photo, type }) => {
        const payload = new FormData();
        const sentName = type === "image/png" ? pngName(name) : jpegName(name);
        payload.append("image", new File([photo], sentName, { type }));
        return client.inbox.job({ payload }).pipe(
          Effect.map(({ jobId }) => UploadMessage.SucceededSendJob({ jobId })),
          settleCommand(
            (error) =>
              UploadMessage.FailedSendJob({
                refusal:
                  error instanceof ImageTypeRefused
                    ? Refusal.RefusedType()
                    : error instanceof ImageTooLarge
                      ? Refusal.RefusedSize()
                      : error instanceof ImageDimensionsRefused
                        ? Refusal.RefusedDimensions()
                        : Refusal.NotSent({ failure: projectFailure(error) }),
              }),
            () => UploadMessage.FailedSendJob({ refusal: Refusal.NotSent({ failure: Failure.Unexpected() }) }),
          ),
        );
      };
    }),
  );
}

// WORDS

/** What a refused file was, in words: "a PDF", "a HEIC photo", "a WebP image", or its type. */
export const kindOf = (file: File): string => {
  const type = file.type.toLowerCase();
  const extension = /\.([^.]+)$/.exec(file.name)?.[1]?.toLowerCase() ?? "";
  if (type === "application/pdf" || extension === "pdf") return "a PDF";
  if (type === "image/heic" || type === "image/heif" || extension === "heic" || extension === "heif") {
    return "a HEIC photo";
  }
  if (type === "image/webp" || extension === "webp") return "a WebP image";
  if (type !== "") return `of the type ${type}`;
  return extension === "" ? "of an unknown type" : `a .${extension} file`;
};

const ACCEPTED_WORDS = "A receipt is sent as a photo or an image: JPEG or PNG.";

/** The words of a photo whose short side is too short, in one place (story 32, mockup 01). */
export const shortSideWords = {
  narrow: [
    "Not sent: the photo is too long and narrow",
    "The receipt would be too small to read. Take a closer photo of the receipt.",
  ],
  small: [
    "Not sent: the photo is too small",
    "It has too few pixels to read the receipt. Send the photo at full size, or take a new photo of the receipt.",
  ],
} as const;

/** The two lines of a refused photo's message: what happened, and what to do. */
export const refusalWords = (refusal: Refusal): readonly [string, string] => {
  switch (refusal._tag) {
    case "WrongType":
      return [`Not sent: this file is ${refusal.kind}`, ACCEPTED_WORDS];
    case "TooMany":
      return ["Not sent: one receipt at a time", "Choose one photo of one receipt."];
    case "TooLarge":
    case "RefusedSize":
      return [
        "Not sent: the photo is larger than 3 MB",
        "It was still too large after shrinking. Take the photo again with only the receipt in the frame.",
      ];
    case "RefusedType":
      return ["Not sent: the server refused this type of file", ACCEPTED_WORDS];
    case "Unreadable":
      return ["Not sent: the photo could not be read", "Choose another photo of the receipt."];
    case "TooNarrow":
      return shortSideWords.narrow;
    case "TooSmall":
      return shortSideWords.small;
    case "RefusedDimensions":
      return [
        "Not sent: the server refused the photo's size in pixels",
        "Each side must be between 256 and 1.568 pixels. Take a closer photo of the receipt.",
      ];
    case "NotSent":
      return [
        "Not sent",
        refusal.failure._tag === "Offline"
          ? "The connection dropped before the receipt arrived. Choose the photo again to send it."
          : "The server did not take the receipt. Choose the photo again to send it.",
      ];
  }
};

// COMPONENT

const busy = (model: UploadModel): boolean =>
  model._tag === "Chosen" || model._tag === "Shrinking" || model._tag === "Sending";

const nameOf = (model: UploadModel): string | null => (model._tag === "Idle" ? null : model.name);

/** The words on the button that opens the picker again: a file of the wrong type is not a photo. */
const chooseAgainWords = (refusal: Refusal): string =>
  refusal._tag === "WrongType" || refusal._tag === "RefusedType" ? "Choose another file" : "Choose another photo";

/** The shrink's typed failure, as the refusal it is. */
const refusalOfShrink = (error: PhotoUnreadable | PhotoTooNarrow | PhotoTooSmall): Refusal =>
  error._tag === "PhotoTooNarrow"
    ? Refusal.TooNarrow()
    : error._tag === "PhotoTooSmall"
      ? Refusal.TooSmall()
      : Refusal.Unreadable();

/**
 * The receipt's own message, by state. `inThread`: the thread already draws the sent job, so the Sent state draws
 * nothing. `chooseAgain` draws the `FileDrop` trigger part again, as "Choose another photo".
 */
const UploadMessageView = (
  h: Html.H<UploadMessage>,
  model: UploadModel,
  inThread: boolean,
  chooseAgain: (label: string) => View.Input<UploadMessage>,
) => {
  switch (model._tag) {
    case "Idle":
      return null;
    case "Chosen":
      return h.div
        .class("msg-out")
        .attr("data-state", "chosen")
        .children(h.span.children(h.b.children("Receipt chosen"), h.span.class("muted").children(model.name)));
    case "Shrinking":
      return h.div
        .class("msg-out")
        .attrs({ "data-state": "shrinking", "aria-busy": "true" })
        .children(
          h.span.children(
            h.b.children("Shrinking the photo"),
            h.span.class("progress").attrs({ role: "progressbar", "aria-label": "Shrinking the photo" }),
          ),
        );
    case "Sending":
      return h.div
        .class("msg-out")
        .attrs({ "data-state": "sending", "aria-busy": "true" })
        .children(
          h.span.children(
            h.b.children("Sending"),
            h.span.class("progress").attrs({ role: "progressbar", "aria-label": "Sending the receipt" }),
          ),
        );
    case "Sent":
      return inThread
        ? null
        : h.div
            .class("msg-out")
            .attr("data-state", "sent")
            .children(h.span.children(h.b.children("Receipt sent"), h.span.class("muted").children(model.name)));
    case "Refused": {
      const [what, todo] = refusalWords(model.refusal);
      return h.div
        .class("msg-out")
        .attrs({ "data-state": "refused", "data-tone": "reject", role: "alert" })
        .children(
          h.span.children(
            h.b.children(what),
            h.span.class("muted").children(todo),
            h.span
              .class("msg-out-actions")
              .children(
                chooseAgain(chooseAgainWords(model.refusal)),
                h.button
                  .class("btn btn--secondary")
                  .attr("type", "button")
                  .on("click", UploadMessage.ClickedRemove())
                  .children("Remove"),
              ),
          ),
        );
    }
  }
};

export const ImageUploadNoDeps = Html.component({
  name: "ImageUpload",
  props: Schema.Struct({
    /** The parent's thread holds the sent job: the Sent message is drawn there, not here. */
    inThread: Schema.optionalKey(Schema.Boolean),
  }),
  model: UploadModel,
  message: UploadMessage,
  events: UploadEvents,
  slots: ["thread", "composer"],
}).make({
  init: () => UploadModel.Idle(),
  update: {
    PickedPhoto: ($, { file }) => $.set(UploadModel.Chosen({ name: file.name })).run(CheckPhoto.make({ file })),
    RejectedFiles: (_, { kind }) =>
      UploadModel.Refused({
        name: null,
        refusal: kind === null ? Refusal.TooMany() : Refusal.WrongType({ kind }),
      }),
    StartedShrinking: ($, { file }) =>
      $.set(UploadModel.Shrinking({ name: file.name })).run(
        ShrinkPhoto.make({ file }).pipe(
          Command.match({
            onSuccess: (photo) => UploadMessage.PreparedPhoto({ name: file.name, photo, type: "image/jpeg" }),
            onFailure: (error) => UploadMessage.FailedShrinkPhoto({ refusal: refusalOfShrink(error) }),
          }),
        ),
      ),
    PreparedPhoto: ($, { name, photo, type }) =>
      withinUploadLimit(photo.size)
        ? $.set(UploadModel.Sending({ name })).run(SendJob.make({ name, photo, type }))
        : UploadModel.Refused({ name, refusal: Refusal.TooLarge() }),
    FailedShrinkPhoto: ($, { refusal }) => UploadModel.Refused({ name: nameOf($.model), refusal }),
    SucceededSendJob: ($, { jobId }) =>
      $.set(UploadModel.Sent({ name: nameOf($.model) ?? "", jobId })).emit(UploadEvents.SentJob({ jobId })),
    FailedSendJob: ($, { refusal }) => UploadModel.Refused({ name: nameOf($.model), refusal }),
    ClickedRemove: ($) => ($.model._tag === "Refused" ? UploadModel.Idle() : $.model),
  },
  view: (h, model) =>
    FileDrop(h, {
      props: { accept: [...ACCEPTED_TYPES], multiple: false, disabled: busy(model) },
      onEmit: {
        Picked: ({ files }) => {
          const [file] = files;
          return file === undefined ? undefined : UploadMessage.PickedPhoto({ file });
        },
        Rejected: ({ files, reason }) => {
          const [file] = files;
          return UploadMessage.RejectedFiles({
            kind: reason === "too-many-files" || file === undefined ? null : kindOf(file),
          });
        },
      },
      view: (fileDrop) =>
        fileDrop
          .root(
            h.div
              .class("upload")
              .style({ position: "relative", minBlockSize: "100%", display: "flex", flexDirection: "column" }),
          )
          .children(
            h.div
              .class("thread")
              .style({ flex: "1" })
              .children(
                h.slots.thread,
                UploadMessageView(h, model, h.props.inThread === true, (label) =>
                  fileDrop.trigger(h.button.class("btn btn--secondary")).children(label),
                ),
              ),
            fileDrop.dragOver ? h.div.class("drop-veil").children("Drop the receipt to send it") : null,
            h.footer
              .class("composer")
              .style({ position: "sticky", insetBlockEnd: "0" })
              .children(
                h.div
                  .class("composer-inner")
                  .children(
                    fileDrop.trigger(h.button.class("btn btn--lg")).children("Add a receipt"),
                    h.slots.composer,
                    h.span
                      .class("composer-hint hide-phone")
                      .children(
                        "Drop a photo anywhere in this window to send a receipt: JPEG or PNG. Each question is answered on its own, from your own receipts.",
                      ),
                  ),
              ),
          ),
    }),
});

/** The upload with its Commands over the browser's client and canvas. */
export const ImageUpload = ImageUploadNoDeps.pipe(
  Component.provide(Layer.mergeAll(ShrinkPhoto.layer, SendJob.layer).pipe(Layer.provide(ApiClient.layer))),
);
