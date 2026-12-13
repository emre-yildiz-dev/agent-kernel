/**
 * The precedent layer's capacity (story 58, REQ-216, AD-12): an approval of a kind whose live entries in the newest
 * memory version already reach `precedentCapacity` is refused as `MemoryAtCapacity` and stores nothing. The stub pack;
 * Record over the default projections. Each test uses a kind of its own. The capacity is the PoC default (20) unless a
 * test applies an operator change; that test runs on its own database, since the setting is global.
 */
import { assert, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { memoryPrecedents, memoryProposals, memoryReviews, memoryVersions } from "@kernel/db/schema/memory";
import { events } from "@kernel/db/schema/record";
import { operatorChanges } from "@kernel/db/schema/settings";
import type { Principal } from "@kernel/domain/api/session";
import { JobId, type ProposalId, RunId, UserId } from "@kernel/domain/ids";
import { Kind, WorkingDay } from "@kernel/domain/vocabulary";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { MemoryAtCapacity } from "@kernel/kernel/memory/errors";
import { Memory } from "@kernel/kernel/memory/Memory";
import { type PrecedentReview, propose, reviewPrecedent } from "@kernel/kernel/memory/proposals";
import { packLayer } from "@kernel/kernel/pack";
import { projections } from "@kernel/kernel/record/projections";
import { makeRecord, Record } from "@kernel/kernel/record/Record";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { stubPack } from "@kernel/test-utils/stubPack";
import { and, count, eq, isNull, type SQL } from "drizzle-orm";
import { Effect, Layer } from "effect";

const uuid7 = (): string => Bun.randomUUIDv7();
const finance = (): Principal => ({ userId: UserId.make(uuid7()), role: "finance" });
const freshKind = () => Kind.make(`special/${uuid7().slice(-8)}`);

const deps = Layer.mergeAll(Calendar.fixed(WorkingDay.make(4)), packLayer(stubPack));
const record = Layer.effect(Record, makeRecord(projections)).pipe(Layer.provide(deps));
const env = Layer.mergeAll(record, deps, Memory.layer);

const review = (proposalId: ProposalId, approve: boolean): PrecedentReview => ({
  _tag: "Review",
  subject: { _tag: "Precedent", proposalId },
  approve,
});

const proposeOne = (kind: Kind) =>
  propose({
    jobId: JobId.make(uuid7()),
    runId: RunId.make(uuid7()),
    kind,
    precedent: { policyRef: "r1", ruling: "Second-hand books count." },
    key: { executionId: uuid7(), stepName: "propose-precedent" },
  });

/** `n` approved precedents of `kind`. */
const fill = (kind: Kind, n: number) =>
  Effect.forEach(Array.from({ length: n }), () =>
    Effect.gen(function* () {
      const proposalId = yield* proposeOne(kind);
      const reviewed = yield* reviewPrecedent({ review: review(proposalId, true), by: finance() });
      assert.isDefined(reviewed.committed);
    }),
  );

const countOf = (
  table: typeof memoryPrecedents | typeof memoryVersions | typeof memoryReviews | typeof events,
  where?: SQL,
) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const query = db.select({ n: count() }).from(table);
    const [row] = yield* where === undefined ? query : query.where(where);
    return row?.n ?? 0;
  });

/** Every row count a refused approval must leave as it was. */
const snapshot = Effect.gen(function* () {
  return {
    precedents: yield* countOf(memoryPrecedents),
    versions: yield* countOf(memoryVersions),
    reviews: yield* countOf(memoryReviews),
    events: yield* countOf(events),
  };
});

const liveOf = (kind: Kind) =>
  countOf(memoryPrecedents, and(eq(memoryPrecedents.kind, kind), isNull(memoryPrecedents.retiredVersionId)));

const isPending = (proposalId: ProposalId) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const proposals = yield* db.select().from(memoryProposals).where(eq(memoryProposals.id, proposalId));
    const reviews = yield* db.select().from(memoryReviews).where(eq(memoryReviews.subjectId, proposalId));
    return proposals.length === 1 && reviews.length === 0;
  });

layer(freshDatabaseLayer("memory_capacity"), { timeout: 240_000 })("capacity at the default (20)", (it) => {
  it.effect(
    "REQ-216: a 21st approval of a full kind is MemoryAtCapacity and stores nothing; the proposal stays pending",
    () =>
      Effect.gen(function* () {
        const kind = freshKind();
        yield* fill(kind, 20);
        assert.strictEqual(yield* liveOf(kind), 20);
        const proposalId = yield* proposeOne(kind);
        const before = yield* snapshot;

        const refused = yield* Effect.flip(reviewPrecedent({ review: review(proposalId, true), by: finance() }));
        assert.instanceOf(refused, MemoryAtCapacity);
        assert.deepStrictEqual(Object.keys(refused), ["_tag"]);
        assert.deepStrictEqual(yield* snapshot, before);
        assert.isTrue(yield* isPending(proposalId));
        assert.strictEqual(yield* liveOf(kind), 20);
      }).pipe(Effect.provide(env)),
  );

  it.effect("REQ-216: with K full, an approval of kind L commits and a rejection of K is stored", () =>
    Effect.gen(function* () {
      const full = freshKind();
      const other = freshKind();
      yield* fill(full, 20);

      const ofOther = yield* proposeOne(other);
      const approved = yield* reviewPrecedent({ review: review(ofOther, true), by: finance() });
      assert.isDefined(approved.committed);

      const ofFull = yield* proposeOne(full);
      const before = yield* countOf(memoryReviews);
      const rejected = yield* reviewPrecedent({ review: review(ofFull, false), by: finance() });
      assert.isUndefined(rejected.committed);
      assert.strictEqual(yield* countOf(memoryReviews), before + 1);
      assert.strictEqual(yield* liveOf(full), 20);
    }).pipe(Effect.provide(env)),
  );

  it.effect("REQ-216: a retired entry does not count against the layer", () =>
    Effect.gen(function* () {
      const kind = freshKind();
      yield* fill(kind, 20);
      const db = yield* Db;
      const [version] = yield* db.select().from(memoryVersions).limit(1);
      const [one] = yield* db.select().from(memoryPrecedents).where(eq(memoryPrecedents.kind, kind)).limit(1);
      if (version === undefined || one === undefined) return assert.fail("nothing seeded");
      // Retiring writes are story 59's; the column is set here to check the count alone.
      yield* db.update(memoryPrecedents).set({ retiredVersionId: version.id }).where(eq(memoryPrecedents.id, one.id));
      const proposalId = yield* proposeOne(kind);
      const reviewed = yield* reviewPrecedent({ review: review(proposalId, true), by: finance() });
      assert.isDefined(reviewed.committed);
      assert.strictEqual(yield* liveOf(kind), 20);
    }).pipe(Effect.provide(env)),
  );

  it.effect("REQ-216: two approvals at 19 at once: one commits, the other is MemoryAtCapacity", () =>
    Effect.gen(function* () {
      const kind = freshKind();
      yield* fill(kind, 19);
      const a = yield* proposeOne(kind);
      const b = yield* proposeOne(kind);
      const results = yield* Effect.all(
        [
          Effect.result(reviewPrecedent({ review: review(a, true), by: finance() })),
          Effect.result(reviewPrecedent({ review: review(b, true), by: finance() })),
        ],
        { concurrency: "unbounded" },
      );
      const failures = results.flatMap((r) => (r._tag === "Failure" ? [r.failure] : []));
      assert.strictEqual(failures.length, 1);
      assert.instanceOf(failures[0], MemoryAtCapacity);
      assert.strictEqual(yield* liveOf(kind), 20);
      // Exactly one of the two is still pending.
      assert.deepStrictEqual([yield* isPending(a), yield* isPending(b)].filter(Boolean).length, 1);
    }).pipe(Effect.provide(env)),
  );
});

layer(freshDatabaseLayer("memory_capacity_set"), { timeout: 120_000 })("capacity from the setting", (it) => {
  it.effect("REQ-216: an applied precedentCapacity change is the limit read in the commit", () =>
    Effect.gen(function* () {
      const db = yield* Db;
      yield* db.insert(operatorChanges).values({
        id: uuid7(),
        setting: "precedentCapacity",
        value: 2,
        proposer: "bootstrap",
        why: "A small layer for the test.",
        loosens: false,
        workingDay: 4,
        appliedAt: new Date(),
      });
      const kind = freshKind();
      yield* fill(kind, 2);
      const proposalId = yield* proposeOne(kind);
      const refused = yield* Effect.flip(reviewPrecedent({ review: review(proposalId, true), by: finance() }));
      assert.instanceOf(refused, MemoryAtCapacity);
      assert.strictEqual(yield* liveOf(kind), 2);
    }).pipe(Effect.provide(env)),
  );
});
