/**
 * `promotion@1`'s `order` step against a fresh database (story 50): the order is fixed as of the request (REQ-388), a
 * golden receipt carries its known answer read through the live Settings from an applied `goldenSet` change (REQ-519,
 * story 72's `goldenSetOf`), a handed-off golden job enters its kind's order on its outcome's day, a golden job whose
 * derived kind is another is moved to its known kind and counted there (REQ-543).
 */
import { assert, layer } from "@effect/vitest";
import { JobId } from "@kernel/domain/ids";
import { Kind } from "@kernel/domain/vocabulary";
import { WorkflowTestLive } from "@kernel/durable/testing";
import { OperatorChanges } from "@kernel/kernel/settings/OperatorChanges";
import { promotion } from "@kernel/kernel/workflows/promotion/promotion";
import { order } from "@kernel/kernel/workflows/promotion/steps";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import {
  bootstrap,
  DAY,
  publish,
  receiptsOf,
  request,
  seedHandOff,
  seedPool,
  servicesFor,
  stubReplay,
  userId,
  uuid7,
} from "./support.js";

const A = Kind.make("alpha/r1");
const B = Kind.make("beta/r1");

/** Services and an engine with only a stub replay registered: `request` starts `promotion@1`, which nothing runs here. */
const env = Layer.mergeAll(
  promotion.layer(() => Effect.never),
  stubReplay(() => undefined).layer,
).pipe(Layer.provideMerge(WorkflowTestLive), Layer.provideMerge(servicesFor()));

const kindOrder = (result: { readonly kinds: ReadonlyArray<{ readonly kind: string }> }, kind: string) =>
  result.kinds.find((k) => k.kind === kind) as
    | {
        readonly kind: string;
        readonly misassignedGolden: number;
        readonly receipts: ReadonlyArray<{
          readonly jobId: string;
          readonly verdict: string;
          readonly judgedDay: number;
        }>;
      }
    | undefined;

layer(freshDatabaseLayer("promotion_order"), { timeout: 120_000 })("promotion@1: the order", (it) => {
  it.effect("the database is bootstrapped", () => TestClock.withLive(Effect.asVoid(bootstrap)));

  it.effect(
    "REQ-519, REQ-543, REQ-388: golden answers, a misassigned and a handed-off golden job, as of the request",
    () =>
      TestClock.withLive(
        Effect.gen(function* () {
          const pooledA = receiptsOf(A, 3);
          const pooledB = receiptsOf(B, 3);
          // Golden jobs of known kind A: two derived as B (pooled under B), one pooled under A and judged "yes" by
          // finance though its answer is "no", one handed off with no kind and no pool row.
          const misassigned = [JobId.make(uuid7()), JobId.make(uuid7())];
          const ownGolden = JobId.make(uuid7());
          const handedOff = JobId.make(uuid7());
          yield* seedPool([
            ...pooledA,
            ...pooledB,
            ...misassigned.map((jobId) => ({
              jobId,
              kind: A,
              derivedKind: B,
              verdict: "yes" as const,
              judgedDay: DAY - 1,
            })),
            { jobId: ownGolden, kind: A, verdict: "yes" as const, judgedDay: DAY - 2 },
          ]);
          yield* seedHandOff(handedOff, DAY - 3);
          const operator = userId();
          yield* (yield* OperatorChanges).proposeAndApply({
            setting: "goldenSet",
            value: [...misassigned, ownGolden, handedOff].map((jobId) => ({ jobId, kind: A, answer: "no" })),
            who: operator,
            why: "the golden set",
          });
          const version = yield* publish(operator);
          const { promotionId, executionId } = yield* request(version, operator);
          const ctx = { promotionId, bundleVersionId: version, executionId };
          const fixed = yield* order(ctx);

          const a = kindOrder(fixed, A);
          const b = kindOrder(fixed, B);
          if (a === undefined || b === undefined) return assert.fail("no order for A or B");
          const aIds = a.receipts.map((r) => r.jobId);
          const bIds = b.receipts.map((r) => r.jobId);
          for (const id of [...misassigned, ownGolden, handedOff]) {
            assert.include(aIds, id);
            assert.notInclude(bIds, id);
          }
          assert.strictEqual(a.misassignedGolden, 2);
          assert.strictEqual(b.misassignedGolden, 0);
          // Every golden receipt carries its known answer, never finance's verdict.
          for (const id of [...misassigned, ownGolden, handedOff]) {
            assert.strictEqual(a.receipts.find((r) => r.jobId === id)?.verdict, "no");
          }
          // Days: the pool's for pooled ones, the outcome's for the handed-off one; newest first.
          assert.strictEqual(a.receipts.find((r) => r.jobId === handedOff)?.judgedDay, DAY - 3);
          assert.strictEqual(a.receipts.find((r) => r.jobId === ownGolden)?.judgedDay, DAY - 2);
          assert.deepStrictEqual(
            a.receipts.map((r) => r.judgedDay),
            [...a.receipts.map((r) => r.judgedDay)].sort((x, y) => y - x),
          );
          assert.deepStrictEqual(pooledB.map((r) => r.jobId).sort(), [...bIds].sort());

          // REQ-388: a verdict appended after the request changes nothing; the same order is fixed again.
          yield* seedPool(receiptsOf(A, 2).map((r) => ({ ...r, judgedDay: DAY })));
          assert.deepStrictEqual(yield* order(ctx), fixed);
        }).pipe(Effect.provide(env)),
      ),
  );
});
