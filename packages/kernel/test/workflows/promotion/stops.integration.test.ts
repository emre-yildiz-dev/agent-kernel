/**
 * `promotion@1` stops each kind after the batch where its answer is known (story 50, REQ-389): A passes at 437, B
 * reaches 4 counted errors, C runs out of pool, and no further replay starts for any of them. A replay of a stopped
 * kind that ends after the stop is in the record and changes no later answer (REQ-390). The live version's results are
 * reused from another promotion, so only the new version is replayed.
 */
import { assert, layer } from "@effect/vitest";
import type { BundleVersionId } from "@kernel/domain/ids";
import { PromotionId } from "@kernel/domain/ids";
import { Record } from "@kernel/kernel/record/Record";
import { promotion } from "@kernel/kernel/workflows/promotion/promotion";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { Effect } from "effect";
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
} from "./support.js";

interface GateEntry {
  readonly kind: string;
  readonly look?: number;
  readonly countedErrors: number;
  readonly passed: boolean;
  readonly notEnoughEvidence: boolean;
}

const tuning = testTuning({ batchSize: 50, pollLimit: 3 });

layer(freshDatabaseLayer("promotion_stops"), { timeout: 120_000 })("promotion@1: stops", (it) => {
  it.effect("the database is bootstrapped", () => TestClock.withLive(Effect.asVoid(bootstrap)));

  it.effect("REQ-389, REQ-390: each kind stops after the batch that answers it; a late result changes nothing", () => {
    // Newest last: receipt i of `count` is the (count − i)th newest. The stub's counted error is "no" issued, "yes"
    // judged, so a "yes" verdict replayed "no" is one.
    const a = receiptsOf("alpha/r1", 500);
    const b = receiptsOf("beta/r1", 100, (i) => (i >= 96 ? "yes" : "no"));
    const c = receiptsOf("gamma/r1", 30);
    // D: its newest receipt's replay ends late; the other four are counted errors, which would fail D past three.
    const d = receiptsOf("delta/r1", 5, (i) => (i < 4 ? "yes" : "no"));
    const late = d[4];
    let underGate: BundleVersionId | undefined;
    const stub = stubReplay((s) => (s.jobId === late?.jobId ? undefined : "no"));
    let appendedLate = false;
    return Effect.gen(function* () {
      const live = yield* seededVersion;
      const all = [...a, ...b, ...c, ...d];
      yield* seedPool(all);
      // Live: "no" everywhere but B's four errors, which the live version gets right.
      yield* seedReplays(
        all.map((r) => ({ jobId: r.jobId, bundleVersionId: live, result: r.verdict === "yes" ? "yes" : "no" })),
      );
      const operator = userId();
      underGate = yield* publish(operator);
      const started = yield* request(underGate, operator);
      // The late replay of D ends once batch 0's gate is recorded.
      const hook = Effect.gen(function* () {
        if (appendedLate || late === undefined || underGate === undefined) return;
        const gates = yield* promotionEventsOf(started.promotionId, "GateComputed");
        if (gates.length === 0) return;
        appendedLate = true;
        yield* (yield* Record).append({
          event: {
            _tag: "ReplayEnded",
            promotionId: PromotionId.make(started.promotionId),
            jobId: late.jobId,
            bundleVersionId: underGate,
            result: "no",
          },
          key: { executionId: `late-${late.jobId}`, stepName: "end" },
        });
      });
      assert.strictEqual(yield* drive(started, hook), "awaiting");
      assert.isTrue(appendedLate);

      const startsOf = (kind: ReadonlyArray<{ readonly jobId: string }>) => {
        const ids = new Set(kind.map((r) => r.jobId));
        return stub.starts.filter((s) => s.bundleVersionId === underGate && ids.has(s.jobId)).length;
      };
      // Batches of 50: A passes at 437, in batch 8 (450 started); B and C stop after batch 0; D too.
      assert.deepStrictEqual(
        { a: startsOf(a), b: startsOf(b), c: startsOf(c), d: startsOf(d) },
        { a: 450, b: 50, c: 30, d: 5 },
      );
      // No live replay started: every live result is reused.
      assert.strictEqual(stub.starts.filter((s) => s.bundleVersionId === live).length, 0);

      const gates = yield* promotionEventsOf(started.promotionId, "GateComputed");
      assert.deepStrictEqual(
        gates.map((g) => g.stepName),
        [...Array.from({ length: 9 }, (_, n) => `batch/${n}/gate`), "gate/final"],
      );
      const entry = (i: number, kind: string) =>
        (gates[i]?.payload as { readonly kinds: ReadonlyArray<GateEntry> } | undefined)?.kinds.find(
          (k) => k.kind === kind,
        );
      const answer = (e: GateEntry | undefined) =>
        e === undefined ? "none" : e.passed ? "passed" : e.notEnoughEvidence ? "not enough evidence" : "failed";
      assert.strictEqual(answer(entry(0, "alpha/r1")), "not enough evidence");
      assert.strictEqual(answer(entry(8, "alpha/r1")), "passed");
      assert.strictEqual(entry(8, "alpha/r1")?.look, 437);
      assert.strictEqual(answer(entry(0, "beta/r1")), "failed");
      assert.strictEqual(entry(0, "beta/r1")?.countedErrors, 4);
      assert.strictEqual(answer(entry(0, "gamma/r1")), "not enough evidence");
      // D stopped on its missing result with nothing walked; its late result is recorded and every later entry keeps
      // the earlier answer, though the four counted errors behind it would now fail it.
      assert.deepStrictEqual(entry(0, "delta/r1"), entry(8, "delta/r1"));
      assert.strictEqual(answer(entry(9, "delta/r1")), "not enough evidence");
      assert.strictEqual(entry(9, "delta/r1")?.countedErrors, 0);
      for (let i = 1; i < gates.length; i++) {
        assert.deepStrictEqual(entry(i, "beta/r1"), entry(0, "beta/r1"));
        assert.deepStrictEqual(entry(i, "gamma/r1"), entry(0, "gamma/r1"));
      }
      const lateEnded = yield* promotionEventsOf(started.promotionId, "ReplayEnded");
      assert.isTrue(lateEnded.some((e) => (e.payload as { jobId: string }).jobId === late?.jobId));
      assert.strictEqual((gates[0]?.payload as { missingResults: number } | undefined)?.missingResults, 1);

      // A second engine build (a crash and resume) runs the body again: the order, the stops and every recorded gate
      // are the same, though D's late result is in the record now, and no replay starts beyond the first build's.
      const firstJobs = new Set(stub.starts.filter((s) => s.bundleVersionId === underGate).map((s) => s.jobId));
      const rebuilt = stubReplay((s) => (s.jobId === late?.jobId ? undefined : "no"));
      const resumed = yield* Effect.gen(function* () {
        const again = yield* promotion.execute(
          { promotionId: started.promotionId, bundleVersionId: underGate as BundleVersionId },
          { discard: true },
        );
        return yield* drive({ promotionId: started.promotionId, executionId: again }, Effect.void, {
          stopAwaiting: false,
        });
      }).pipe(Effect.provide(engineFor(rebuilt, { tuning })));
      assert.strictEqual(resumed, "suspended");
      assert.deepStrictEqual(yield* promotionEventsOf(started.promotionId, "GateComputed"), gates);
      const secondJobs = rebuilt.starts.filter((s) => s.bundleVersionId === underGate).map((s) => s.jobId);
      assert.isTrue(secondJobs.every((id) => firstJobs.has(id)));
      assert.strictEqual(new Set(secondJobs).size, firstJobs.size);
    }).pipe(Effect.provide(engineFor(stub, { tuning })));
  });
});
