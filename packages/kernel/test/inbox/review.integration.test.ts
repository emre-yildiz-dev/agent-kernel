/**
 * A review through the Inbox against a fresh database (story 57, REQ-214, INV-11, INV-17): a finance user's approval
 * of a precedent proposal commits a new memory version with the precedent; a refusal stores the review alone; the
 * reviewer is the session's principal, never a payload field; a review of an unknown merge is `MergeNotFound` (story
 * 59, whose own tests drive a merge), and a student
 * version's (the signature of a promotion, story 50) is refused for an unknown promotion. The proposal is made by
 * `propose`, as the walk's `propose-precedent` step makes it. Only finance reviews a precedent (the role table of
 * story 74): an operator and an employee are refused.
 */
import { assert, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { memoryPrecedents, memoryReviews, memoryVersions } from "@kernel/db/schema/memory";
import { events } from "@kernel/db/schema/record";
import { JobId, ProposalId, RunId } from "@kernel/domain/ids";
import { Kind } from "@kernel/domain/vocabulary";
import { Inbox } from "@kernel/kernel/inbox/Inbox";
import { propose } from "@kernel/kernel/memory/proposals";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { eq, max, sql } from "drizzle-orm";
import { Effect } from "effect";
import { uuid7 } from "../workflows/support.js";
import { envFor, principalOf } from "./support.js";

const KIND = Kind.make("special/r1");
const PRECEDENT = { policyRef: "r1", ruling: "Second-hand books count." } as const;

const proposeOne = Effect.gen(function* () {
  const jobId = JobId.make(uuid7());
  const runId = RunId.make(uuid7());
  const proposalId = yield* propose({
    jobId,
    runId,
    kind: KIND,
    precedent: PRECEDENT,
    key: { executionId: uuid7(), stepName: "propose-precedent" },
  });
  return { jobId, runId, proposalId };
});

const reviewOf = (proposalId: string, approve: boolean) => ({
  _tag: "Review",
  subject: { _tag: "Precedent", proposalId },
  approve,
});

const newestNumber = Effect.gen(function* () {
  const db = yield* Db;
  const [row] = yield* db.select({ n: max(memoryVersions.number) }).from(memoryVersions);
  return row?.n ?? 0;
});

const typesOfProposal = (proposalId: string) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const rows = yield* db
      .select({ type: events.type })
      .from(events)
      .where(
        sql`${events.payload}->>'proposalId' = ${proposalId} or ${events.payload}->'subject'->>'proposalId' = ${proposalId}`,
      )
      .orderBy(events.position);
    return rows.map((row) => row.type);
  });

layer(freshDatabaseLayer("inbox_review"), { timeout: 120_000 })("Review through the Inbox", (it) => {
  it.effect("REQ-214: a finance user's approval commits a review, a new version and the precedent", () =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const db = yield* Db;
      const { runId, proposalId } = yield* proposeOne;
      const before = yield* newestNumber;
      const finance = principalOf("finance");
      const other = principalOf("finance");
      // A payload that names another reviewer: decoded with the default options, the key is dropped (INV-17).
      yield* inbox.accept({ ...reviewOf(proposalId, true), reviewer: `user:${other.userId}` }, finance);

      const reviews = yield* db.select().from(memoryReviews).where(eq(memoryReviews.subjectId, proposalId));
      assert.deepStrictEqual(
        reviews.map((row) => ({ producer: row.producer, reviewer: row.reviewer, approve: row.approve })),
        [{ producer: `run:${runId}`, reviewer: `user:${finance.userId}`, approve: true }],
      );
      const precedents = yield* db.select().from(memoryPrecedents).where(eq(memoryPrecedents.sourceId, proposalId));
      assert.strictEqual(precedents.length, 1);
      const [version] = yield* db
        .select()
        .from(memoryVersions)
        .where(eq(memoryVersions.id, precedents[0]?.versionId ?? uuid7()));
      assert.strictEqual(version?.number, before + 1);
      assert.strictEqual(precedents[0]?.reviewId, reviews[0]?.id);
      assert.deepStrictEqual(precedents[0]?.content, PRECEDENT);
      assert.deepStrictEqual(yield* typesOfProposal(proposalId), [
        "PrecedentProposed",
        "ReviewRecorded",
        "PrecedentCommitted",
      ]);
    }).pipe(Effect.provide(envFor([]))),
  );

  it.effect("REQ-214: a refusal stores the review and no precedent; a second review is ProposalReviewed", () =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const db = yield* Db;
      const { proposalId } = yield* proposeOne;
      const before = yield* newestNumber;
      yield* inbox.accept(reviewOf(proposalId, false), principalOf("finance"));
      assert.strictEqual(yield* newestNumber, before);
      assert.strictEqual(
        (yield* db.select().from(memoryPrecedents).where(eq(memoryPrecedents.sourceId, proposalId))).length,
        0,
      );
      assert.deepStrictEqual(yield* typesOfProposal(proposalId), ["PrecedentProposed", "ReviewRecorded"]);

      const again = yield* Effect.flip(inbox.accept(reviewOf(proposalId, true), principalOf("finance")));
      assert.strictEqual(again._tag, "ProposalReviewed");
      assert.deepStrictEqual(yield* typesOfProposal(proposalId), ["PrecedentProposed", "ReviewRecorded"]);
    }).pipe(Effect.provide(envFor([]))),
  );

  it.effect("REQ-214: a review of an unknown proposal is ProposalNotFound and stores nothing", () =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const unknown = ProposalId.make(uuid7());
      const error = yield* Effect.flip(inbox.accept(reviewOf(unknown, true), principalOf("finance")));
      assert.strictEqual(error._tag, "ProposalNotFound");
      assert.deepStrictEqual(Object.keys(error), ["_tag"]);
      assert.deepStrictEqual(yield* typesOfProposal(unknown), []);
    }).pipe(Effect.provide(envFor([]))),
  );

  it.effect("AD-17: an operator's or an employee's review of a precedent is RoleRefused and stores nothing", () =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const { proposalId } = yield* proposeOne;
      const before = yield* newestNumber;
      for (const role of ["operator", "employee"] as const) {
        const error = yield* Effect.flip(inbox.accept(reviewOf(proposalId, true), principalOf(role)));
        assert.strictEqual(error._tag, "RoleRefused");
      }
      assert.strictEqual(yield* newestNumber, before);
      assert.deepStrictEqual(yield* typesOfProposal(proposalId), ["PrecedentProposed"]);
    }).pipe(Effect.provide(envFor([]))),
  );

  it.effect(
    "a review of an unknown merge is MergeNotFound; of an unknown student version's promotion, PromotionNotFound",
    () =>
      Effect.gen(function* () {
        const inbox = yield* Inbox;
        const merge = { _tag: "Review", subject: { _tag: "Merge", distillationId: uuid7() }, approve: true };
        const version = { _tag: "Review", subject: { _tag: "StudentVersion", promotionId: uuid7() }, approve: true };
        assert.strictEqual((yield* Effect.flip(inbox.accept(merge, principalOf("finance"))))._tag, "MergeNotFound");
        // The signature of a promotion is built (story 50): an unknown promotion is refused, nothing stored.
        assert.strictEqual(
          (yield* Effect.flip(inbox.accept(version, principalOf("operator"))))._tag,
          "PromotionNotFound",
        );
      }).pipe(Effect.provide(envFor([]))),
  );
});
