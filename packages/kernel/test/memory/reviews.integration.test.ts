/**
 * The review store against a fresh database (story 75): every row of the plan's I/O matrix, with the stub pack. Rows
 * are read by a raw select on `memory.reviews` and events by their payload, each scoped by a subject id of its own.
 */
import { assert, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { memoryReviews } from "@kernel/db/schema/memory";
import { events } from "@kernel/db/schema/record";
import type { Principal } from "@kernel/domain/api/session";
import { DistillationId, PromotionId, ProposalId, ReviewId, RunId, UserId } from "@kernel/domain/ids";
import type { Review } from "@kernel/domain/messages/in/humanVerdict";
import { WorkingDay } from "@kernel/domain/vocabulary";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { MemoryUnavailable, ReviewerIsProducer } from "@kernel/kernel/memory/errors";
import { KernelRule, Reviews } from "@kernel/kernel/memory/Reviews";
import { packLayer } from "@kernel/kernel/pack";
import { projections } from "@kernel/kernel/record/projections";
import { makeRecord, Record } from "@kernel/kernel/record/Record";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { stubPack } from "@kernel/test-utils/stubPack";
import { asc, eq, sql } from "drizzle-orm";
import { Effect, Layer, Option } from "effect";

const uuid7 = (): string => Bun.randomUUIDv7();
const principal = (userId: UserId): Principal => ({ userId, role: "finance" });

const deps = Layer.mergeAll(Calendar.fixed(WorkingDay.make(1)), packLayer(stubPack));
const record = Layer.effect(Record, makeRecord(projections)).pipe(Layer.provide(deps));
const store = Reviews.layer.pipe(Layer.provide(Layer.mergeAll(record, deps)));

const reviewRows = (subjectId: string) =>
  Effect.gen(function* () {
    const db = yield* Db;
    return yield* db
      .select()
      .from(memoryReviews)
      .where(eq(memoryReviews.subjectId, subjectId))
      .orderBy(asc(memoryReviews.reviewedAt), asc(memoryReviews.id));
  });

/** The `ReviewRecorded` events whose subject carries `subjectId`, whatever its variant. */
const subjectEvents = (subjectId: string) =>
  Effect.gen(function* () {
    const db = yield* Db;
    return yield* db
      .select({ type: events.type, payload: events.payload })
      .from(events)
      .where(
        sql`${events.type} = 'ReviewRecorded' and (${events.payload}->'subject'->>'proposalId' = ${subjectId}
          or ${events.payload}->'subject'->>'distillationId' = ${subjectId}
          or ${events.payload}->'subject'->>'promotionId' = ${subjectId})`,
      )
      .orderBy(asc(events.position));
  });

const eventsOfReview = (reviewId: string) =>
  Effect.gen(function* () {
    const db = yield* Db;
    return yield* db
      .select({ type: events.type })
      .from(events)
      .where(sql`${events.payload}->>'reviewId' = ${reviewId}`);
  });

const precedentReview = (proposalId: ProposalId, approve: boolean, note?: string): Review => ({
  _tag: "Review",
  subject: { _tag: "Precedent", proposalId },
  approve,
  ...(note === undefined ? {} : { note }),
});

layer(freshDatabaseLayer("memory_reviews"), { timeout: 120_000 })("Reviews", (it) => {
  it.effect("REQ-293: an approving and a refusing review are stored with producer, reviewer and verdict", () =>
    Effect.gen(function* () {
      const reviews = yield* Reviews;
      const proposalId = ProposalId.make(uuid7());
      const runId = RunId.make(uuid7());
      const u1 = UserId.make(uuid7());
      const u2 = UserId.make(uuid7());
      const producer = { _tag: "Run", runId } as const;

      const approving = yield* reviews.record({
        review: precedentReview(proposalId, true),
        producer,
        by: principal(u1),
      });
      const refusing = yield* reviews.record({
        review: precedentReview(proposalId, false, "the clause covers taxis only"),
        producer,
        by: principal(u2),
      });

      const rows = yield* reviewRows(proposalId);
      assert.deepStrictEqual(
        rows.map((row) => ({
          id: row.id,
          subject: row.subject,
          producer: row.producer,
          reviewer: row.reviewer,
          approve: row.approve,
          reason: row.reason,
        })),
        [
          {
            id: approving,
            subject: "precedent",
            producer: `run:${runId}`,
            reviewer: `user:${u1}`,
            approve: true,
            reason: null,
          },
          {
            id: refusing,
            subject: "precedent",
            producer: `run:${runId}`,
            reviewer: `user:${u2}`,
            approve: false,
            reason: "the clause covers taxis only",
          },
        ],
      );
      const recorded = yield* subjectEvents(proposalId);
      assert.deepStrictEqual(
        recorded.map((event) => event.payload),
        [
          {
            _tag: "ReviewRecorded",
            reviewId: approving,
            subject: { _tag: "Precedent", proposalId },
            producer: { _tag: "Run", runId },
            reviewer: { _tag: "User", userId: u1 },
            approve: true,
          },
          {
            _tag: "ReviewRecorded",
            reviewId: refusing,
            subject: { _tag: "Precedent", proposalId },
            producer: { _tag: "Run", runId },
            reviewer: { _tag: "User", userId: u2 },
            approve: false,
          },
        ],
      );
    }).pipe(Effect.provide(store)),
  );

  it.effect("REQ-215: a payload that names another reviewer is stored under the session's user", () =>
    Effect.gen(function* () {
      const reviews = yield* Reviews;
      const proposalId = ProposalId.make(uuid7());
      const u1 = UserId.make(uuid7());
      const u9 = UserId.make(uuid7());
      // Handed to the store undecoded, so the extra field reaches it: the store must not read it.
      const payload = { ...precedentReview(proposalId, true), reviewer: `user:${u9}` };
      const reviewId = yield* reviews.record({
        review: payload as Review,
        producer: { _tag: "Run", runId: RunId.make(uuid7()) },
        by: principal(u1),
      });
      const rows = yield* reviewRows(proposalId);
      assert.deepStrictEqual(
        rows.map((row) => row.reviewer),
        [`user:${u1}`],
      );
      const recorded = yield* subjectEvents(proposalId);
      assert.deepStrictEqual(
        recorded.map((event) => (event.payload as { reviewer: unknown }).reviewer),
        [{ _tag: "User", userId: u1 }],
      );
      assert.strictEqual(rows[0]?.id, reviewId);
    }).pipe(Effect.provide(store)),
  );

  it.effect("INV-11: a self-review is refused by PostgreSQL, leaving no row and no event", () =>
    Effect.gen(function* () {
      const reviews = yield* Reviews;
      const proposalId = ProposalId.make(uuid7());
      const u1 = UserId.make(uuid7());
      const error = yield* Effect.flip(
        reviews.record({
          review: precedentReview(proposalId, true),
          producer: { _tag: "User", userId: u1 },
          by: principal(u1),
        }),
      );
      assert.instanceOf(error, ReviewerIsProducer);
      assert.deepStrictEqual(Object.keys(error), ["_tag"]);
      assert.strictEqual((yield* reviewRows(proposalId)).length, 0);
      assert.strictEqual((yield* subjectEvents(proposalId)).length, 0);
    }).pipe(Effect.provide(store)),
  );

  it.effect("INV-11: a named kernel rule reviews a merge", () =>
    Effect.gen(function* () {
      const reviews = yield* Reviews;
      const distillationId = DistillationId.make(uuid7());
      const runId = RunId.make(uuid7());
      const reviewId = yield* reviews.record({
        review: { _tag: "Review", subject: { _tag: "Merge", distillationId }, approve: true },
        producer: { _tag: "Run", runId },
        by: KernelRule.make("replay-unchanged"),
      });
      const rows = yield* reviewRows(distillationId);
      assert.deepStrictEqual(
        rows.map((row) => ({ id: row.id, subject: row.subject, producer: row.producer, reviewer: row.reviewer })),
        [{ id: reviewId, subject: "merge", producer: `run:${runId}`, reviewer: "rule:replay-unchanged" }],
      );
      const recorded = yield* subjectEvents(distillationId);
      assert.deepStrictEqual(
        recorded.map((event) => (event.payload as { reviewer: unknown }).reviewer),
        [{ _tag: "Rule", rule: "replay-unchanged" }],
      );
    }).pipe(Effect.provide(store)),
  );

  it.effect("INV-17: two sessions review one proposal at once, each under its own user", () =>
    Effect.gen(function* () {
      const reviews = yield* Reviews;
      const proposalId = ProposalId.make(uuid7());
      const producer = { _tag: "Run", runId: RunId.make(uuid7()) } as const;
      const u1 = UserId.make(uuid7());
      const u2 = UserId.make(uuid7());
      const ids = yield* Effect.all(
        [
          reviews.record({ review: precedentReview(proposalId, true), producer, by: principal(u1) }),
          reviews.record({ review: precedentReview(proposalId, false), producer, by: principal(u2) }),
        ],
        { concurrency: "unbounded" },
      );
      const rows = yield* reviewRows(proposalId);
      const byReviewer = new Map(rows.map((row) => [row.reviewer, { id: row.id, approve: row.approve }]));
      assert.strictEqual(rows.length, 2);
      assert.deepStrictEqual(byReviewer.get(`user:${u1}`), { id: ids[0], approve: true });
      assert.deepStrictEqual(byReviewer.get(`user:${u2}`), { id: ids[1], approve: false });
      assert.strictEqual((yield* subjectEvents(proposalId)).length, 2);
    }).pipe(Effect.provide(store)),
  );

  it.effect("INV-11: a rerun with the same key stores one row and one event and returns the same id", () =>
    Effect.gen(function* () {
      const reviews = yield* Reviews;
      const proposalId = ProposalId.make(uuid7());
      const input = {
        review: precedentReview(proposalId, true),
        producer: { _tag: "Run", runId: RunId.make(uuid7()) } as const,
        by: principal(UserId.make(uuid7())),
        key: { executionId: uuid7(), stepName: "review" },
      };
      const first = yield* reviews.record(input);
      const second = yield* reviews.record(input);
      assert.strictEqual(second, first);
      assert.strictEqual((yield* reviewRows(proposalId)).length, 1);
      assert.strictEqual((yield* eventsOfReview(first)).length, 1);
      assert.strictEqual((yield* subjectEvents(proposalId)).length, 1);
    }).pipe(Effect.provide(store)),
  );

  it.effect("byId returns a recorded review's subject, producer, reviewer and verdict; none for an unknown id", () =>
    Effect.gen(function* () {
      const reviews = yield* Reviews;
      const proposalId = ProposalId.make(uuid7());
      const runId = RunId.make(uuid7());
      const u1 = UserId.make(uuid7());
      const reviewId = yield* reviews.record({
        review: precedentReview(proposalId, false, "not a clause of this policy"),
        producer: { _tag: "Run", runId },
        by: principal(u1),
      });
      assert.deepStrictEqual(
        yield* reviews.byId(reviewId),
        Option.some({
          reviewId,
          subject: { _tag: "Precedent", proposalId },
          producer: { _tag: "Run", runId },
          reviewer: { _tag: "User", userId: u1 },
          approve: false,
          note: Option.some("not a clause of this policy"),
        }),
      );

      const distillationId = DistillationId.make(uuid7());
      const producerUser = UserId.make(uuid7());
      const ruleReview = yield* reviews.record({
        review: { _tag: "Review", subject: { _tag: "Merge", distillationId }, approve: true },
        producer: { _tag: "User", userId: producerUser },
        by: KernelRule.make("replay-unchanged"),
      });
      assert.deepStrictEqual(
        yield* reviews.byId(ruleReview),
        Option.some({
          reviewId: ruleReview,
          subject: { _tag: "Merge", distillationId },
          producer: { _tag: "User", userId: producerUser },
          reviewer: { _tag: "Rule", rule: "replay-unchanged" },
          approve: true,
          note: Option.none(),
        }),
      );

      assert.deepStrictEqual(yield* reviews.byId(ReviewId.make(uuid7())), Option.none());
    }).pipe(Effect.provide(store)),
  );

  it.effect("an operator's review of a student version is stored under `promotion` and maps back", () =>
    Effect.gen(function* () {
      const reviews = yield* Reviews;
      const promotionId = PromotionId.make(uuid7());
      const producer = UserId.make(uuid7());
      const operator = UserId.make(uuid7());
      const reviewId = yield* reviews.record({
        review: { _tag: "Review", subject: { _tag: "StudentVersion", promotionId }, approve: true },
        producer: { _tag: "User", userId: producer },
        by: { userId: operator, role: "operator" },
      });
      const rows = yield* reviewRows(promotionId);
      assert.deepStrictEqual(
        rows.map((row) => ({ id: row.id, subject: row.subject, subjectId: row.subjectId, reviewer: row.reviewer })),
        [{ id: reviewId, subject: "promotion", subjectId: promotionId, reviewer: `user:${operator}` }],
      );
      const recorded = yield* subjectEvents(promotionId);
      assert.deepStrictEqual(
        recorded.map((event) => (event.payload as { reviewId: unknown }).reviewId),
        [reviewId],
      );
      assert.deepStrictEqual(
        yield* reviews.byId(reviewId),
        Option.some({
          reviewId,
          subject: { _tag: "StudentVersion", promotionId },
          producer: { _tag: "User", userId: producer },
          reviewer: { _tag: "User", userId: operator },
          approve: true,
          note: Option.none(),
        }),
      );
    }).pipe(Effect.provide(store)),
  );

  it.effect("byId: a row that does not map back to the event is MemoryUnavailable, field-free", () =>
    Effect.gen(function* () {
      const reviews = yield* Reviews;
      const db = yield* Db;
      const id = uuid7();
      // A `bootstrap` producer: the table admits it, the event's producer union does not.
      yield* db.insert(memoryReviews).values({
        id,
        subject: "promotion",
        subjectId: uuid7(),
        producer: "bootstrap",
        reviewer: `user:${uuid7()}`,
        approve: true,
      });
      const error = yield* Effect.flip(reviews.byId(ReviewId.make(id)));
      assert.instanceOf(error, MemoryUnavailable);
      assert.deepStrictEqual(Object.keys(error), ["_tag"]);
    }).pipe(Effect.provide(store)),
  );
});
