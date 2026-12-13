/**
 * `promotion@1` after its gate (story 50): two of three kinds pass and wait for a signature; an approving review by a
 * person who is not the publisher wakes the workflow, which loads and verifies the row and commits `PromotionSigned`
 * with the `settings.promotions` row (REQ-194, REQ-196). A review of another promotion, or a disapproving one, is
 * refused with no row and no `PromotionSigned` (the plan's Check row). More passed kinds than the cap refuse without a
 * wait (REQ-197). The signature is completed here as the Inbox completes it: the review is stored through `Reviews`,
 * then the approval is completed with its id.
 */
import { assert, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { memoryReviews } from "@kernel/db/schema/memory";
import { ladder } from "@kernel/db/schema/projection";
import { promotions } from "@kernel/db/schema/settings";
import { type PromotionId, UserId } from "@kernel/domain/ids";
import { Reviews } from "@kernel/kernel/memory/Reviews";
import { promotion, promotionSignature } from "@kernel/kernel/workflows/promotion/promotion";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { count, eq } from "drizzle-orm";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import {
  bootstrap,
  drive,
  engineFor,
  finish,
  promotionEventsOf,
  publish,
  receiptsOf,
  request,
  seededVersion,
  seedPool,
  seedReplays,
  stubReplay,
  testTuning,
  userId,
  uuid7,
} from "./support.js";

/** One batch covers every order here. */
const tuning = testTuning({ batchSize: 500 });

/** Stores a review of `promotionId` by `reviewer`, with `producer` as the publisher, and returns its id. */
const review = (promotionId: string, producer: UserId, reviewer: UserId, approve: boolean) =>
  Effect.gen(function* () {
    return yield* (yield* Reviews).record({
      review: { _tag: "Review", subject: { _tag: "StudentVersion", promotionId: promotionId as PromotionId }, approve },
      producer: { _tag: "User", userId: producer },
      by: { userId: reviewer, role: "operator" },
    });
  });

/** Completes the promotion's signature with `reviewId`, as the Inbox does. */
const sign = (started: { readonly executionId: string }, reviewId: string) =>
  promotionSignature.complete({ workflow: promotion, executionId: started.executionId, reviewId });

const reasonsOf = (promotionId: string) =>
  Effect.map(promotionEventsOf(promotionId, "PromotionRefused"), (rows) =>
    rows.map((r) => (r.payload as { readonly reason: string }).reason),
  );

const promotionRows = (promotionId: string) =>
  Effect.gen(function* () {
    const db = yield* Db;
    return yield* db.select().from(promotions).where(eq(promotions.id, promotionId));
  });

layer(freshDatabaseLayer("promotion_signature"), { timeout: 120_000 })("promotion@1: the signature", (it) => {
  it.effect("the database is bootstrapped", () => TestClock.withLive(Effect.asVoid(bootstrap)));

  const stub = stubReplay(() => "no");
  const publisher = userId();
  const signer = userId();

  it.effect("REQ-196, the Check row: two of three kinds pass; a review of another promotion is refused", () =>
    Effect.gen(function* () {
      const live = yield* seededVersion;
      const all = [...receiptsOf("alpha/r1", 437), ...receiptsOf("beta/r1", 437), ...receiptsOf("gamma/r1", 10)];
      yield* seedPool(all);
      yield* seedReplays(all.map((r) => ({ jobId: r.jobId, bundleVersionId: live, result: "no" as const })));
      const version = yield* publish(publisher);
      const started = yield* request(version, publisher);
      assert.strictEqual(yield* drive(started), "awaiting");
      const final = (yield* promotionEventsOf(started.promotionId, "GateComputed")).at(-1);
      if (final === undefined) return assert.fail("no final gate");
      assert.deepStrictEqual(
        (final.payload as { kinds: ReadonlyArray<{ kind: string; passed: boolean }> }).kinds.map((k) => [
          k.kind,
          k.passed,
        ]),
        [
          ["alpha/r1", true],
          ["beta/r1", true],
          ["gamma/r1", false],
        ],
      );
      // An approving review, by a person, of ANOTHER promotion.
      const other = yield* review(uuid7(), publisher, signer, true);
      yield* sign(started, other);
      assert.strictEqual(yield* finish(started), "refused");
      assert.deepStrictEqual(yield* reasonsOf(started.promotionId), ["signature-refused"]);
      assert.deepStrictEqual(yield* promotionEventsOf(started.promotionId, "PromotionSigned"), []);
      assert.deepStrictEqual(yield* promotionRows(started.promotionId), []);
    }).pipe(Effect.provide(engineFor(stub, { tuning }))),
  );

  it.effect("the Check row: a disapproving review completes the wait and is refused", () =>
    Effect.gen(function* () {
      const version = yield* publish(publisher);
      const started = yield* request(version, publisher);
      assert.strictEqual(yield* drive(started), "awaiting");
      yield* sign(started, yield* review(started.promotionId, publisher, signer, false));
      assert.strictEqual(yield* finish(started), "refused");
      assert.deepStrictEqual(yield* reasonsOf(started.promotionId), ["signature-refused"]);
      assert.deepStrictEqual(yield* promotionRows(started.promotionId), []);
    }).pipe(Effect.provide(engineFor(stub, { tuning }))),
  );

  it.effect("REQ-194, REQ-196: an approval by another operator commits the row and PromotionSigned with A and B", () =>
    Effect.gen(function* () {
      const db = yield* Db;
      const version = yield* publish(publisher);
      const started = yield* request(version, publisher);
      assert.strictEqual(yield* drive(started), "awaiting");
      const reviewId = yield* review(started.promotionId, publisher, signer, true);
      yield* sign(started, reviewId);
      assert.strictEqual(yield* finish(started), "signed");
      const signed = yield* promotionEventsOf(started.promotionId, "PromotionSigned");
      assert.deepStrictEqual(
        signed.map((s) => s.payload),
        [
          {
            _tag: "PromotionSigned",
            promotionId: started.promotionId,
            bundleVersionId: version,
            kinds: ["alpha/r1", "beta/r1"],
            reviewId,
            signer,
          } as never,
        ],
      );
      const rows = yield* promotionRows(started.promotionId);
      assert.deepStrictEqual(
        rows.map((r) => ({ bundleVersionId: r.bundleVersionId, kinds: r.kinds, reviewId: r.reviewId })),
        [{ bundleVersionId: version, kinds: ["alpha/r1", "beta/r1"], reviewId }],
      );
      const earned = yield* db.select().from(ladder).where(eq(ladder.earned, true));
      assert.sameMembers(
        earned.map((r) => r.kind),
        ["alpha/r1", "beta/r1"],
      );
      // A second completion is ignored: one row, one event.
      yield* sign(started, reviewId);
      const [reviews] = yield* db.select({ n: count() }).from(memoryReviews);
      assert.isAbove(reviews?.n ?? 0, 0);
      assert.strictEqual((yield* promotionRows(started.promotionId)).length, 1);
    }).pipe(Effect.provide(engineFor(stub, { tuning }))),
  );
});

layer(freshDatabaseLayer("promotion_cap"), { timeout: 120_000 })("promotion@1: the cap", (it) => {
  it.effect("the database is bootstrapped", () => TestClock.withLive(Effect.asVoid(bootstrap)));

  it.effect("REQ-197: more passed kinds than the cap refuse as earned-kinds-cap, with no wait", () => {
    const stub = stubReplay(() => "no");
    return Effect.gen(function* () {
      const live = yield* seededVersion;
      const all = [...receiptsOf("alpha/r1", 437), ...receiptsOf("beta/r1", 437)];
      yield* seedPool(all);
      yield* seedReplays(all.map((r) => ({ jobId: r.jobId, bundleVersionId: live, result: "no" as const })));
      const publisher = UserId.make(uuid7());
      const version = yield* publish(publisher);
      const started = yield* request(version, publisher);
      assert.strictEqual(yield* drive(started), "refused");
      assert.deepStrictEqual(yield* reasonsOf(started.promotionId), ["earned-kinds-cap"]);
      const gates = yield* promotionEventsOf(started.promotionId, "GateComputed");
      assert.notInclude(
        gates.map((g) => g.stepName),
        "gate/final",
      );
    }).pipe(Effect.provide(engineFor(stub, { tuning, values: { earnedKindsCap: 1 } })));
  });
});
