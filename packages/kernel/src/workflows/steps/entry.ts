/**
 * Walk step 1, `entry` (story 16, REQ-101): the duplicate lookup. An earlier job with the same first image makes this
 * job a duplicate, rejected by rule with the reason "duplicate" and no model call. The answer is recorded in
 * `DuplicateChecked`; a rerun reads it and never looks again.
 */
import type { DuplicateChecked } from "@kernel/domain/events/walk";
import type { DomainPack } from "@kernel/domain/pack";
import { Effect, Schema } from "effect";
import { earlierJobWithImage } from "../duplicate.js";
import {
  appendKeyed,
  findEvent,
  issueByRule,
  jobReceived,
  ownEvents,
  PackResultInvalid,
  type WalkContext,
} from "./context.js";

export const entryStep = "entry";

/** The step's result: a tag. */
export const EntryResult = Schema.Literals(["new", "duplicate"]);
export type EntryResult = typeof EntryResult.Type;

export const entry = (pack: DomainPack, ctx: WalkContext, rejection: string) =>
  Effect.gen(function* () {
    const own = yield* ownEvents(ctx, entryStep);
    let checked: DuplicateChecked | undefined = findEvent(own, "DuplicateChecked");
    if (checked === undefined) {
      const received = yield* jobReceived(ctx);
      const imageId = pack.recordImages(received.event.item)[0];
      if (imageId === undefined) return yield* new PackResultInvalid();
      const duplicateOf = yield* earlierJobWithImage({ jobId: ctx.jobId, imageId, position: received.position });
      const event: DuplicateChecked = {
        _tag: "DuplicateChecked",
        jobId: ctx.jobId,
        ...(duplicateOf === undefined ? {} : { duplicateOf }),
      };
      checked = (yield* appendKeyed(ctx, entryStep, event)).stored.event as DuplicateChecked;
    }
    if (checked.duplicateOf === undefined) return "new" as const;
    yield* issueByRule(pack, ctx, entryStep, { rejection, reason: "duplicate", rule: "duplicate" });
    return "duplicate" as const;
  });
