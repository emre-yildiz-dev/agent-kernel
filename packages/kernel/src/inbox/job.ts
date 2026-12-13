/**
 * The `Job` handler of the Inbox (story 22, REQ-100, REQ-332 to REQ-334, REQ-511, AD-4, AD-22). Every image the pack
 * names for the item is checked first (size, type from its first bytes, sides from its header); a refusal stores
 * nothing, appends nothing, starts nothing, and counts once in `kernel_refused_uploads_total` with its tag as
 * `reason`. Then the job id is minted, each image is stored under its SHA-256, `JobReceived` is appended with the
 * principal as submitter, and the walk is started without waiting for it. The append comes before the start: the
 * walk's `entry` reads `JobReceived`. There is no dedupe here: the walk's `entry` rejects a duplicate (REQ-263).
 */
import type { Principal } from "@kernel/domain/api/session";
import { JobId, type PromotionId, type QuestionId } from "@kernel/domain/ids";
import { refusedUploadsTotal } from "@kernel/observability/metrics/kernel";
import { Effect, Metric } from "effect";
import { Pack } from "../pack.js";
import { Record } from "../record/Record.js";
import { Settings } from "../settings/Settings.js";
import type { walkOf } from "../workflows/walk.js";
import { type ImageRefusal, inspectImage, isRefusal, type StoredMediaType } from "./image.js";

/** The walk's definition, as the Inbox starts it. The Inbox never builds it: its layer is handed one. */
export type WalkDefinition = ReturnType<typeof walkOf>["workflow"];

/** What the Inbox answers for an in message it took: the id it minted. A later handler adds its own. */
export interface Accepted {
  readonly jobId?: JobId;
  readonly questionId?: QuestionId;
  readonly promotionId?: PromotionId;
}

/** The decoded `Job` message: its item as the pack's `item` Schema types it. */
export interface JobMessage {
  readonly _tag: "Job";
  readonly item: unknown;
}

/** Counts one refused upload under its tag (REQ-334). */
const countRefusal = (refusal: ImageRefusal) =>
  refusedUploadsTotal.pipe(Metric.withAttributes({ reason: refusal._tag }), Metric.update(1));

/** Checks every image of the item before anything is stored: each with its media type, in order, or the first refusal. */
const inspectAll = (images: ReadonlyArray<Uint8Array>, maxBytes: number) =>
  Effect.gen(function* () {
    const checked: Array<{ readonly bytes: Uint8Array; readonly mediaType: StoredMediaType }> = [];
    for (const bytes of images) {
      const inspected = inspectImage(bytes, maxBytes);
      if (isRefusal(inspected)) {
        yield* countRefusal(inspected);
        return yield* Effect.fail(inspected);
      }
      checked.push({ bytes, mediaType: inspected.mediaType });
    }
    return checked;
  });

/** Takes one `Job`: checks, stores, appends, starts the walk with `{ discard: true }`, and answers the job id. */
export const acceptJob = (walk: WalkDefinition) => (message: JobMessage, principal: Principal) =>
  Effect.gen(function* () {
    const pack = yield* Pack;
    const record = yield* Record;
    const settings = yield* Settings;
    const { imageMaxBytes } = yield* settings.values;
    // A documented narrowing: the item decoded against the pack's own `item` Schema.
    const item = message.item as never;
    const checked = yield* inspectAll(pack.itemImages(item), imageMaxBytes);

    const jobId = JobId.make(Bun.randomUUIDv7());
    const imageIds = yield* Effect.forEach(checked, ({ bytes, mediaType }) => record.storeImage(bytes, mediaType));
    const policy = yield* settings.policy;
    yield* record.append({
      event: {
        _tag: "JobReceived",
        jobId,
        item: pack.recordItem(item, imageIds),
        submitter: principal.userId,
        policyVersionId: policy.policyVersionId,
      } as never,
    });
    yield* walk.execute({ jobId }, { discard: true });
    const accepted: Accepted = { jobId };
    return accepted;
  });
