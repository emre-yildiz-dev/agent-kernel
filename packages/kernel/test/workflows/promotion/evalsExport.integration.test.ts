/**
 * The `evals` export's publishers and refusal reasons (story 55, REQ-562, REQ-563), against a fresh database
 * bootstrapped with the stub pack, with a real `promotion@1` on the in-memory engine. The export is read through
 * `Outbox.export("evals", …)` as an operator.
 */
import { assert, expect, layer } from "@effect/vitest";
import type { Principal } from "@kernel/domain/api/session";
import { UserId } from "@kernel/domain/ids";
import { Outbox } from "@kernel/kernel/outbox/Outbox";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import {
  bootstrap,
  DAY,
  drive,
  engineFor,
  publish,
  receiptsOf,
  request,
  seededVersion,
  seedPool,
  seedReplays,
  stubReplay,
  testTuning,
  uuid7,
} from "./support.js";

const tuning = testTuning({ batchSize: 500 });
const operator: Principal = { userId: UserId.make(uuid7()), role: "operator" };

const evals = (params?: unknown) =>
  Effect.gen(function* () {
    return yield* (yield* Outbox).export("evals", operator, params);
  });

const withOutbox = (stub: ReturnType<typeof stubReplay>, values: { readonly earnedKindsCap?: number } = {}) =>
  Effect.provide(Outbox.layer.pipe(Layer.provideMerge(engineFor(stub, { tuning, values }))));

layer(freshDatabaseLayer("evals_s55_publication_cap"), { timeout: 120_000 })(
  "The evals export: publishers and refusals (story 55)",
  (it) => {
    it.effect("the database is bootstrapped", () => TestClock.withLive(Effect.asVoid(bootstrap)));

    it.effect(
      "REQ-562: each published version with its publisher and working day; bootstrap's too; newest last",
      () => {
        const stub = stubReplay(() => "no");
        return Effect.gen(function* () {
          const seeded = yield* seededVersion;
          const publisher = UserId.make(uuid7());
          const version = yield* publish(publisher);
          const { versions } = yield* evals();
          const ours = versions?.find((entry) => entry.bundleVersionId === version);
          expect(ours).toEqual({ bundleVersionId: version, publishedBy: publisher, workingDay: DAY });
          expect(versions?.find((entry) => entry.bundleVersionId === seeded)?.publishedBy).toBe("bootstrap");
          expect(versions?.at(-1)?.bundleVersionId).toBe(version);
          // The filter narrows the versions; no bundle content is sent.
          expect((yield* evals({ bundleVersionId: version })).versions).toEqual([ours]);
          for (const entry of versions ?? []) {
            expect(Object.keys(entry).sort()).toEqual(["bundleVersionId", "publishedBy", "workingDay"]);
          }
        }).pipe(withOutbox(stub));
      },
    );

    it.effect(
      "REQ-563: a promotion over the cap on earned kinds is listed refused with reason earned-kinds-cap",
      () => {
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
          const listed = (yield* evals()).promotions.find((p) => p.promotionId === started.promotionId);
          expect(listed?.state).toBe("refused");
          expect(listed?.refusal).toBe("earned-kinds-cap");
        }).pipe(withOutbox(stub, { earnedKindsCap: 1 }));
      },
    );
  },
);
