/**
 * The `RequestPromotion` handler of the Inbox (story 50, REQ-192, INV-4, INV-17, AD-4): an operator asks for a
 * published bundle version to pass the gate. Refused as `ValueRefused`, with nothing stored, when the version is
 * unknown, is the live one, or was published by the bootstrap (it has no person who published it, so nobody could be
 * kept from signing it, AD-11). Otherwise the promotion id is minted, `PromotionRequested` is appended with the
 * principal, never a payload field, and `promotion@1` is started without waiting for it. The append comes before the
 * start: the workflow's `order` reads the request's record position.
 */
import { ValueRefused } from "@kernel/domain/errors";
import { type BundleVersionId, PromotionId } from "@kernel/domain/ids";
import { Effect, Option } from "effect";
import { Record } from "../record/Record.js";
import { Settings } from "../settings/Settings.js";
import { promotion } from "../workflows/promotion/promotion.js";
import { publisherOf } from "../workflows/promotion/steps.js";
import type { HandlerContext } from "./dispatch.js";
import type { Accepted } from "./job.js";

/** The decoded `RequestPromotion` message. Its `why` is read by no one but the person: no event field holds it. */
export interface RequestPromotionMessage {
  readonly _tag: "RequestPromotion";
  readonly bundleVersionId: BundleVersionId;
  readonly why: string;
}

/** Takes one `RequestPromotion`: checks, appends `PromotionRequested`, starts `promotion@1`, answers the id. */
export const acceptRequestPromotion = (message: RequestPromotionMessage, { principal }: HandlerContext) =>
  Effect.gen(function* () {
    const settings = yield* Settings;
    const record = yield* Record;
    const { bundleVersionId } = message;
    const found = yield* Effect.option(settings.bundleVersion(bundleVersionId));
    if (Option.isNone(found)) return yield* new ValueRefused();
    if ((yield* settings.liveBundle).bundleVersionId === bundleVersionId) return yield* new ValueRefused();
    const publisher = yield* publisherOf(bundleVersionId);
    if (Option.isNone(publisher) || publisher.value === "bootstrap") return yield* new ValueRefused();

    const promotionId = PromotionId.make(Bun.randomUUIDv7());
    yield* record.append({ event: { _tag: "PromotionRequested", promotionId, bundleVersionId, by: principal.userId } });
    yield* promotion.execute({ promotionId, bundleVersionId }, { discard: true });
    const accepted: Accepted = { promotionId };
    return accepted;
  });
