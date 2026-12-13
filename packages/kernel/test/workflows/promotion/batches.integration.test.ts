/**
 * `promotion@1` over a stub `replay@1` (story 50): batches newest verdict first (REQ-192), one execution per promotion
 * id (REQ-289), live results reused only from the same live version (REQ-193), and a batch whose replays get no result
 * (REQ-539). Each block is a fresh database: the judged pool is the database's, so kinds never leak between them.
 */
import { assert, layer } from "@effect/vitest";
import { type BundleVersionId, PromotionId, ReviewId } from "@kernel/domain/ids";
import { Record } from "@kernel/kernel/record/Record";
import { promotion } from "@kernel/kernel/workflows/promotion/promotion";
import { recordingTracing } from "@kernel/observability/spans/spanRecorder";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import {
  bootstrap,
  drive,
  engineFor,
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

interface GateEvent {
  readonly missingResults: number;
  readonly kinds: ReadonlyArray<{
    readonly kind: string;
    readonly passed: boolean;
    readonly notEnoughEvidence: boolean;
    readonly countedErrors: number;
  }>;
}

const live = <A, E, R>(effect: Effect.Effect<A, E, R>) => TestClock.withLive(effect);

layer(freshDatabaseLayer("promotion_batches"), { timeout: 120_000 })("promotion@1: batches", (it) => {
  it.effect("the database is bootstrapped", () => live(Effect.asVoid(bootstrap)));

  it.effect("REQ-192, REQ-289: three batches of 20, newest verdict first; one execution for the same id", () => {
    const stub = stubReplay(() => "no");
    const tracing = recordingTracing(true);
    return Effect.gen(function* () {
      const receipts = receiptsOf("gamma/r1", 60);
      yield* seedPool(receipts);
      const operator = userId();
      const version = yield* publish(operator);
      const started = yield* request(version, operator);
      // The same promotion started again is the same execution (REQ-289).
      const again = yield* promotion.execute(
        { promotionId: started.promotionId, bundleVersionId: version },
        { discard: true },
      );
      assert.strictEqual(again, started.executionId);
      assert.strictEqual(yield* drive(started), "refused");

      // Newest verdict first: the last seeded is the newest, so batch 0 holds the last 20.
      const newStarts = stub.starts.filter((s) => s.bundleVersionId === version).map((s) => s.jobId);
      const newest = receipts.map((r) => r.jobId).reverse();
      assert.sameMembers(newStarts.slice(0, 20), newest.slice(0, 20));
      assert.sameMembers(newStarts.slice(20, 40), newest.slice(20, 40));
      assert.sameMembers(newStarts.slice(40, 60), newest.slice(40, 60));
      assert.strictEqual(newStarts.length, 60);

      const gates = yield* promotionEventsOf(started.promotionId, "GateComputed");
      assert.deepStrictEqual(
        gates.map((g) => g.stepName),
        ["batch/0/gate", "batch/1/gate", "batch/2/gate"],
      );
      const last = gates[2]?.payload as GateEvent | undefined;
      assert.deepStrictEqual(last?.kinds, [
        { kind: "gamma/r1", countedErrors: 0, passed: false, notEnoughEvidence: true, misassignedGolden: 0 } as never,
      ]);
      const refused = yield* promotionEventsOf(started.promotionId, "PromotionRefused");
      assert.deepStrictEqual(
        refused.map((r) => (r.payload as { reason: string }).reason),
        ["no-kind-passed"],
      );
      // Each batch slept and checked: its `batch/<n>/poll/<i>` sleep and `batch/<n>/check/<i>` step ran, each an
      // activity with a span of its own name.
      const spanNames = tracing.exported().map((span) => span.name);
      for (const n of [0, 1, 2]) {
        assert.isTrue(
          spanNames.some((name) => name.includes(`batch/${n}/poll/0`)),
          `batch ${n} slept`,
        );
        assert.isTrue(
          spanNames.some((name) => name.includes(`batch/${n}/check/0`)),
          `batch ${n} checked`,
        );
      }
    }).pipe(Effect.provide(engineFor(stub).pipe(Layer.provideMerge(tracing.layer))));
  });

  it.effect("REQ-193: the live version is replayed only where no result of it exists", () => {
    const stub = stubReplay(() => "no");
    return Effect.gen(function* () {
      const liveVersion = yield* seededVersion;
      const receipts = receiptsOf("delta/r1", 40);
      yield* seedPool(receipts);
      // Another promotion already replayed the live version on half the set.
      const reused = receipts.slice(0, 20);
      yield* seedReplays(reused.map((r) => ({ jobId: r.jobId, bundleVersionId: liveVersion, result: "no" as const })));
      const operator = userId();
      const version = yield* publish(operator);
      const started = yield* request(version, operator);
      yield* drive(started);
      const liveStarts = stub.starts
        .filter((s) => s.promotionId === started.promotionId && s.bundleVersionId === liveVersion)
        .map((s) => s.jobId);
      const delta = new Set<string>(receipts.map((r) => r.jobId));
      assert.sameMembers(
        liveStarts.filter((id) => delta.has(id)),
        receipts.slice(20).map((r) => r.jobId),
      );
    }).pipe(Effect.provide(engineFor(stub)));
  });

  it.effect("REQ-193: a result for an older live version, before a signed promotion, is not reused", () => {
    const stub = stubReplay(() => "no");
    return Effect.gen(function* () {
      const oldLive = yield* seededVersion;
      const receipts = receiptsOf("epsilon/r1", 10);
      yield* seedPool(receipts);
      yield* seedReplays(receipts.map((r) => ({ jobId: r.jobId, bundleVersionId: oldLive, result: "no" as const })));
      const operator = userId();
      const signedVersion = yield* publish(operator);
      // A signed promotion makes `signedVersion` live.
      yield* (yield* Record).append({
        event: {
          _tag: "PromotionSigned",
          promotionId: PromotionId.make(uuid7()),
          bundleVersionId: signedVersion,
          kinds: [],
          reviewId: ReviewId.make(uuid7()),
          signer: userId(),
        },
      });
      const version = yield* publish(operator);
      const started = yield* request(version, operator);
      yield* drive(started);
      const ofStarted = stub.starts.filter((s) => s.promotionId === started.promotionId);
      for (const receipt of receipts) {
        assert.isTrue(
          ofStarted.some((s) => s.jobId === receipt.jobId && s.bundleVersionId === signedVersion),
          "the signed version is replayed",
        );
        assert.isFalse(ofStarted.some((s) => s.jobId === receipt.jobId && s.bundleVersionId === oldLive));
      }
    }).pipe(Effect.provide(engineFor(stub)));
  });
});

layer(freshDatabaseLayer("promotion_missing"), { timeout: 120_000 })("promotion@1: missing results", (it) => {
  it.effect("the database is bootstrapped", () => live(Effect.asVoid(bootstrap)));

  it.effect("REQ-539: a batch of 100 where 30 replays get no result records 30 and stops the kind", () => {
    let versionUnderGate: BundleVersionId | undefined;
    const receipts = receiptsOf("zeta/r1", 150);
    // The 30 newest receipts' new-version replays are refused: no `ReplayEnded`.
    const refused = new Set<string>(receipts.slice(-30).map((r) => r.jobId));
    const stub = stubReplay((s) => (s.bundleVersionId === versionUnderGate && refused.has(s.jobId) ? undefined : "no"));
    return Effect.gen(function* () {
      const liveVersion = yield* seededVersion;
      yield* seedPool(receipts);
      yield* seedReplays(
        receipts.map((r) => ({ jobId: r.jobId, bundleVersionId: liveVersion, result: "no" as const })),
      );
      const operator = userId();
      versionUnderGate = yield* publish(operator);
      const started = yield* request(versionUnderGate, operator);
      assert.strictEqual(yield* drive(started), "refused");
      const gates = yield* promotionEventsOf(started.promotionId, "GateComputed");
      assert.deepStrictEqual(
        gates.map((g) => g.stepName),
        ["batch/0/gate"],
      );
      const gate = gates[0]?.payload as GateEvent | undefined;
      assert.strictEqual(gate?.missingResults, 30);
      assert.deepStrictEqual(
        gate?.kinds.map(({ passed, notEnoughEvidence }) => ({ passed, notEnoughEvidence })),
        [{ passed: false, notEnoughEvidence: true }],
      );
      // No further replay started for the stopped kind.
      assert.strictEqual(stub.starts.filter((s) => s.bundleVersionId === versionUnderGate).length, 100);
    }).pipe(Effect.provide(engineFor(stub, { tuning: testTuning({ batchSize: 100 }) })));
  });
});
