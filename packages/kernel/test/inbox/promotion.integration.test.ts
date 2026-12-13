/**
 * A promotion through the Inbox against a fresh database (story 50, REQ-192, REQ-194, REQ-195, INV-11, INV-17), with
 * `promotion@1` and a stub `replay@1` on the in-memory engine. The ticket's Verify: operator one publishes and requests,
 * the gate passes, operator one's signature is refused `SignerIsPublisher` with no review row and no event, operator two
 * signs, and the ladder holds the kind as earned. And the refusals of a request (an unknown version, the live one, the
 * bootstrap's) and of a signature (an unknown promotion, one not waiting).
 */
import { assert, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { memoryReviews } from "@kernel/db/schema/memory";
import { ladder } from "@kernel/db/schema/projection";
import { events } from "@kernel/db/schema/record";
import type { Principal } from "@kernel/domain/api/session";
import { type BundleVersionId, PromotionId } from "@kernel/domain/ids";
import { Inbox } from "@kernel/kernel/inbox/Inbox";
import { Reviews } from "@kernel/kernel/memory/Reviews";
import { promotion } from "@kernel/kernel/workflows/promotion/promotion";
import { walkOf } from "@kernel/kernel/workflows/walk";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { stubPack } from "@kernel/test-utils/stubPack";
import { count, desc, eq } from "drizzle-orm";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import {
  bootstrap,
  drive,
  engineFor,
  finish,
  promotionEventsOf,
  receiptsOf,
  seededVersion,
  seedPool,
  seedReplays,
  stubReplay,
  testTuning,
  userId,
  uuid7,
} from "../workflows/promotion/support.js";

const KIND = "alpha/r1";
const stub = stubReplay(() => "no");
const env = Inbox.layer(walkOf(stubPack).workflow).pipe(
  Layer.provide(Reviews.layer),
  Layer.provideMerge(engineFor(stub, { tuning: testTuning({ batchSize: 500 }) })),
);

const operatorOne: Principal = { userId: userId(), role: "operator" };
const operatorTwo: Principal = { userId: userId(), role: "operator" };

const signature = (promotionId: string, approve = true) => ({
  _tag: "Review",
  subject: { _tag: "StudentVersion", promotionId },
  approve,
});

/** How many review rows and `ReviewRecorded` events the database holds. */
const reviewCounts = Effect.gen(function* () {
  const db = yield* Db;
  const [rows] = yield* db.select({ n: count() }).from(memoryReviews);
  const [recorded] = yield* db.select({ n: count() }).from(events).where(eq(events.type, "ReviewRecorded"));
  return { rows: rows?.n ?? -1, events: recorded?.n ?? -1 };
});

/** Publishes a draft over the seeded memory version through the Inbox, and returns the new version's id. */
const publishThroughInbox = (by: Principal) =>
  Effect.gen(function* () {
    const inbox = yield* Inbox;
    const db = yield* Db;
    const [seeded] = yield* db
      .select({ payload: events.payload })
      .from(events)
      .where(eq(events.type, "BundleVersionPublished"))
      .limit(1);
    if (seeded === undefined) return assert.fail("no published version");
    const bundle = (seeded.payload as { readonly bundle: { readonly memoryVersionId: string } }).bundle;
    yield* inbox.accept(
      {
        _tag: "PublishBundle",
        bundle: {
          model: { provider: "scripted", modelId: `student-${uuid7()}` },
          memoryVersionId: bundle.memoryVersionId,
          instructions: stubPack.defaults.instructions,
          examples: [],
          values: stubPack.defaults.bundleValues,
        },
        why: "a stronger student",
      },
      by,
    );
    const [latest] = yield* db
      .select({ payload: events.payload })
      .from(events)
      .where(eq(events.type, "BundleVersionPublished"))
      .orderBy(desc(events.position))
      .limit(1);
    if (latest === undefined) return assert.fail("no published version");
    return (latest.payload as { readonly bundleVersionId: BundleVersionId }).bundleVersionId;
  });

const requestThroughInbox = (bundleVersionId: string, by: Principal) =>
  Effect.gen(function* () {
    const accepted = yield* (yield* Inbox).accept({ _tag: "RequestPromotion", bundleVersionId, why: "it passed" }, by);
    const promotionId = accepted.promotionId;
    if (promotionId === undefined) return assert.fail("no promotion id");
    const executionId = yield* promotion.executionId({
      promotionId,
      bundleVersionId: bundleVersionId as BundleVersionId,
    });
    return { promotionId, executionId };
  });

layer(freshDatabaseLayer("inbox_promotion"), { timeout: 120_000 })("a promotion through the Inbox", (it) => {
  it.effect("the database is bootstrapped", () => TestClock.withLive(Effect.asVoid(bootstrap)));

  it.effect("Verify: published, requested, gate passed, the publisher's signature refused, another signs, earned", () =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const db = yield* Db;
      const live = yield* seededVersion;
      const receipts = receiptsOf(KIND, 437);
      yield* seedPool(receipts);
      yield* seedReplays(receipts.map((r) => ({ jobId: r.jobId, bundleVersionId: live, result: "no" as const })));

      const version = yield* publishThroughInbox(operatorOne);
      const started = yield* requestThroughInbox(version, operatorOne);
      // REQ-192: `PromotionRequested` with the principal.
      const requested = yield* promotionEventsOf(started.promotionId, "PromotionRequested");
      assert.deepStrictEqual(
        requested.map((r) => r.payload),
        [
          {
            _tag: "PromotionRequested",
            promotionId: started.promotionId,
            bundleVersionId: version,
            by: operatorOne.userId,
          } as never,
        ],
      );
      assert.strictEqual(yield* drive(started), "awaiting");

      // REQ-195, INV-11: the publisher signs; nothing is stored and the promotion still waits.
      const before = yield* reviewCounts;
      const refused = yield* Effect.flip(inbox.accept(signature(started.promotionId), operatorOne));
      assert.strictEqual(refused._tag, "SignerIsPublisher");
      assert.deepStrictEqual(Object.keys(refused), ["_tag"]);
      assert.deepStrictEqual(yield* reviewCounts, before);
      assert.strictEqual(yield* drive(started), "awaiting");

      // REQ-194: another operator signs.
      yield* inbox.accept(signature(started.promotionId), operatorTwo);
      assert.strictEqual(yield* finish(started), "signed");
      const signed = yield* promotionEventsOf(started.promotionId, "PromotionSigned");
      assert.deepStrictEqual(
        signed.map((s) => (s.payload as { kinds: ReadonlyArray<string>; signer: string }).signer),
        [operatorTwo.userId],
      );
      const [row] = yield* db.select().from(ladder).where(eq(ladder.kind, KIND));
      assert.strictEqual(row?.earned, true);

      // Signed: a second signature finds nothing waiting.
      const again = yield* Effect.flip(inbox.accept(signature(started.promotionId), operatorTwo));
      assert.strictEqual(again._tag, "PromotionNotAwaitingSignature");
    }).pipe(Effect.provide(env)),
  );

  it.effect(
    "a request for an unknown version, the live one or the bootstrap's is ValueRefused and stores nothing",
    () =>
      Effect.gen(function* () {
        const inbox = yield* Inbox;
        const db = yield* Db;
        const [liveEvent] = yield* db
          .select({ payload: events.payload })
          .from(events)
          .where(eq(events.type, "PromotionSigned"))
          .orderBy(desc(events.position))
          .limit(1);
        if (liveEvent === undefined) return assert.fail("nothing signed yet");
        const liveVersion = (liveEvent.payload as { bundleVersionId: string }).bundleVersionId;
        const seeded = yield* seededVersion;
        const [before] = yield* db.select({ n: count() }).from(events);
        for (const bundleVersionId of [uuid7(), liveVersion, seeded]) {
          const error = yield* Effect.flip(
            inbox.accept({ _tag: "RequestPromotion", bundleVersionId, why: "a test" }, operatorOne),
          );
          assert.strictEqual(error._tag, "ValueRefused");
        }
        const [after] = yield* db.select({ n: count() }).from(events);
        assert.strictEqual(after?.n, before?.n);
      }).pipe(Effect.provide(env)),
  );

  it.effect("a signature of an unknown promotion is PromotionNotFound; of one still gating, not awaiting", () =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const unknown = yield* Effect.flip(inbox.accept(signature(PromotionId.make(uuid7())), operatorTwo));
      assert.strictEqual(unknown._tag, "PromotionNotFound");
      const version = yield* publishThroughInbox(operatorOne);
      const started = yield* requestThroughInbox(version, operatorOne);
      // Not driven: its gate is not final.
      const early = yield* Effect.flip(inbox.accept(signature(started.promotionId), operatorTwo));
      assert.strictEqual(early._tag, "PromotionNotAwaitingSignature");
    }).pipe(Effect.provide(env)),
  );
});
