/**
 * Test helpers that append the ladder's events through Record (story 48). Stories 50 and 51 write them in production,
 * with the guarded `settings.promotions` row; no production function here.
 */
import { BundleVersionId, PromotionId, ReviewId, UserId } from "@kernel/domain/ids";
import { Kind } from "@kernel/domain/vocabulary";
import { Record } from "@kernel/kernel/record/Record";
import { Effect } from "effect";

const uuid7 = (): string => Bun.randomUUIDv7();

/** Appends a `PromotionSigned` of `bundleVersionId` for `kinds`. */
export const signPromotion = (bundleVersionId: string, kinds: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const record = yield* Record;
    yield* record.append({
      event: {
        _tag: "PromotionSigned",
        promotionId: PromotionId.make(uuid7()),
        bundleVersionId: BundleVersionId.make(bundleVersionId),
        kinds: kinds.map((kind) => Kind.make(kind)),
        reviewId: ReviewId.make(uuid7()),
        signer: UserId.make(uuid7()),
      },
    });
  });

/** Appends a `KindDemoted` of `kind` under `bundleVersionId`. */
export const demoteKind = (bundleVersionId: string, kind: string) =>
  Effect.gen(function* () {
    const record = yield* Record;
    yield* record.append({
      event: {
        _tag: "KindDemoted",
        kind: Kind.make(kind),
        bundleVersionId: BundleVersionId.make(bundleVersionId),
        windowDays: 5,
        countedErrors: 3 as never,
        judged: 60 as never,
      },
    });
  });

/** Appends a `KindOverridden` of `kind`. */
export const overrideKind = (kind: string, earned: boolean) =>
  Effect.gen(function* () {
    const record = yield* Record;
    yield* record.append({
      event: { _tag: "KindOverridden", kind: Kind.make(kind), earned, by: UserId.make(uuid7()), reason: "a test" },
    });
  });
