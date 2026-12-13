/**
 * Precedent proposals, their review and the live read against a fresh database (story 57): the plan's rows REQ-214,
 * REQ-217, REQ-272 and REQ-437, and the races. The stub pack; Record over the default projections. Every test of the
 * file shares one database, so version numbers are read relative to the newest one, and rows are found by their own
 * ids.
 */
import { assert, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { memoryPrecedents, memoryProposals, memoryReviews, memoryVersions } from "@kernel/db/schema/memory";
import { events } from "@kernel/db/schema/record";
import type { Principal } from "@kernel/domain/api/session";
import { JobId, MemoryVersionId, ProposalId, RunId, UserId } from "@kernel/domain/ids";
import { Kind, WorkingDay } from "@kernel/domain/vocabulary";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { ProposalNotFound, ProposalReviewed } from "@kernel/kernel/memory/errors";
import { Memory } from "@kernel/kernel/memory/Memory";
import { type PrecedentReview, propose, reviewPrecedent } from "@kernel/kernel/memory/proposals";
import { insertMemoryVersion } from "@kernel/kernel/memory/versions";
import { packLayer } from "@kernel/kernel/pack";
import { RecordUnavailable } from "@kernel/kernel/record/errors";
import { projections } from "@kernel/kernel/record/projections";
import { makeRecord, Record } from "@kernel/kernel/record/Record";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { stubPack } from "@kernel/test-utils/stubPack";
import { eq, max, sql } from "drizzle-orm";
import { Effect, Layer } from "effect";

const uuid7 = (): string => Bun.randomUUIDv7();
const finance = (): Principal => ({ userId: UserId.make(uuid7()), role: "finance" });
const KIND = Kind.make("special/r1");

const deps = Layer.mergeAll(Calendar.fixed(WorkingDay.make(4)), packLayer(stubPack));
const record = Layer.effect(Record, makeRecord(projections)).pipe(Layer.provide(deps));
const env = Layer.mergeAll(record, deps, Memory.layer);

/** Record whose append of `tag` fails with `RecordUnavailable`; every other append is the real one. */
const recordFailingOn = (tag: string) =>
  Layer.effect(
    Record,
    Effect.gen(function* () {
      const real = yield* makeRecord(projections);
      return Record.of({
        ...real,
        append: (input) =>
          (input.event as { readonly _tag: string })._tag === tag
            ? Effect.fail(new RecordUnavailable())
            : real.append(input),
      });
    }),
  ).pipe(Layer.provide(deps));

const envFailingOn = (tag: string) => Layer.mergeAll(recordFailingOn(tag), deps, Memory.layer);

const review = (proposalId: ProposalId, approve: boolean): PrecedentReview => ({
  _tag: "Review",
  subject: { _tag: "Precedent", proposalId },
  approve,
});

/** Proposes one precedent for a job of its own, under a key of its own. */
const proposeOne = (a: { readonly kind?: Kind; readonly ruling?: string } = {}) =>
  Effect.gen(function* () {
    const jobId = JobId.make(uuid7());
    const runId = RunId.make(uuid7());
    const proposalId = yield* propose({
      jobId,
      runId,
      kind: a.kind ?? KIND,
      precedent: { policyRef: "r1", ruling: a.ruling ?? "Second-hand books count." },
      key: { executionId: uuid7(), stepName: "propose-precedent" },
    });
    return { jobId, runId, proposalId };
  });

const newestNumber = Effect.gen(function* () {
  const db = yield* Db;
  const [row] = yield* db.select({ n: max(memoryVersions.number) }).from(memoryVersions);
  return row?.n ?? 0;
});

const versionNumber = (id: string) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const [row] = yield* db.select().from(memoryVersions).where(eq(memoryVersions.id, id));
    return row?.number;
  });

/** Inserts the next memory version, as a later commit would. */
const nextVersion = Effect.gen(function* () {
  const db = yield* Db;
  return yield* insertMemoryVersion(db, { number: (yield* newestNumber) + 1, workingDay: WorkingDay.make(4) });
});

const reviewRowsOf = (proposalId: string) =>
  Effect.gen(function* () {
    const db = yield* Db;
    return yield* db.select().from(memoryReviews).where(eq(memoryReviews.subjectId, proposalId));
  });

const precedentRowsOf = (proposalId: string) =>
  Effect.gen(function* () {
    const db = yield* Db;
    return yield* db.select().from(memoryPrecedents).where(eq(memoryPrecedents.sourceId, proposalId));
  });

const proposalRowsOf = (jobId: string) =>
  Effect.gen(function* () {
    const db = yield* Db;
    return yield* db.select().from(memoryProposals).where(eq(memoryProposals.jobId, jobId));
  });

/** The types of the events whose payload names the proposal, in append order. */
const eventsOfProposal = (proposalId: string) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const rows = yield* db
      .select({ type: events.type, jobId: events.jobId })
      .from(events)
      .where(
        sql`${events.payload}->>'proposalId' = ${proposalId} or ${events.payload}->'subject'->>'proposalId' = ${proposalId}`,
      )
      .orderBy(events.position);
    return rows;
  });

const readAt = (memoryVersionId: MemoryVersionId, kind?: Kind) =>
  Effect.gen(function* () {
    const memory = yield* Memory;
    return (yield* memory.precedents({ memoryVersionId, ...(kind === undefined ? {} : { kind }) })).map(
      (p) => p.precedentId as string,
    );
  });

layer(freshDatabaseLayer("memory_precedents"), { timeout: 120_000 })("precedents", (it) => {
  it.effect("REQ-212: a proposal is the event and the row; a rerun under its key stores nothing", () =>
    Effect.gen(function* () {
      const jobId = JobId.make(uuid7());
      const runId = RunId.make(uuid7());
      const input = {
        jobId,
        runId,
        kind: KIND,
        precedent: { policyRef: "r1", ruling: "Second-hand books count." },
        key: { executionId: uuid7(), stepName: "propose-precedent" },
      };
      const first = yield* propose(input);
      const second = yield* propose(input);
      assert.strictEqual(second, first);
      const rows = yield* proposalRowsOf(jobId);
      assert.deepStrictEqual(
        rows.map((row) => ({ id: row.id, kind: row.kind, producer: row.producer, content: row.content })),
        [{ id: first, kind: KIND, producer: `run:${runId}`, content: input.precedent }],
      );
      assert.deepStrictEqual(yield* eventsOfProposal(first), [{ type: "PrecedentProposed", jobId }]);
    }).pipe(Effect.provide(env)),
  );

  it.effect("REQ-214, REQ-437: an approval stores the review, a new version and the precedent citing it", () =>
    Effect.gen(function* () {
      const { jobId, runId, proposalId } = yield* proposeOne();
      const before = yield* newestNumber;
      const reviewer = finance();
      const result = yield* reviewPrecedent({ review: review(proposalId, true), by: reviewer });
      const committed = result.committed;
      if (committed === undefined) return assert.fail("the approval committed nothing");

      assert.strictEqual(yield* versionNumber(committed.memoryVersionId), before + 1);
      const reviews = yield* reviewRowsOf(proposalId);
      assert.deepStrictEqual(
        reviews.map((row) => ({ id: row.id, producer: row.producer, reviewer: row.reviewer, approve: row.approve })),
        [{ id: result.reviewId, producer: `run:${runId}`, reviewer: `user:${reviewer.userId}`, approve: true }],
      );
      const precedents = yield* precedentRowsOf(proposalId);
      assert.deepStrictEqual(
        precedents.map((row) => ({
          id: row.id,
          kind: row.kind,
          versionId: row.versionId,
          retiredVersionId: row.retiredVersionId,
          reviewId: row.reviewId,
          reviewSubject: row.reviewSubject,
          content: row.content,
        })),
        [
          {
            id: committed.precedentId,
            kind: KIND,
            versionId: committed.memoryVersionId,
            retiredVersionId: null,
            reviewId: result.reviewId,
            reviewSubject: "precedent",
            content: { policyRef: "r1", ruling: "Second-hand books count." },
          },
        ],
      );
      assert.deepStrictEqual(yield* eventsOfProposal(proposalId), [
        { type: "PrecedentProposed", jobId },
        { type: "ReviewRecorded", jobId: null },
        { type: "PrecedentCommitted", jobId },
      ]);
    }).pipe(Effect.provide(env)),
  );

  it.effect("REQ-214: a refusal stores the review and its event, and no version and no precedent", () =>
    Effect.gen(function* () {
      const { jobId, proposalId } = yield* proposeOne();
      const before = yield* newestNumber;
      const result = yield* reviewPrecedent({ review: review(proposalId, false), by: finance() });
      assert.isUndefined(result.committed);
      assert.strictEqual(yield* newestNumber, before);
      assert.deepStrictEqual(
        (yield* reviewRowsOf(proposalId)).map((row) => ({ id: row.id, approve: row.approve })),
        [{ id: result.reviewId, approve: false }],
      );
      assert.strictEqual((yield* precedentRowsOf(proposalId)).length, 0);
      assert.deepStrictEqual(yield* eventsOfProposal(proposalId), [
        { type: "PrecedentProposed", jobId },
        { type: "ReviewRecorded", jobId: null },
      ]);
    }).pipe(Effect.provide(env)),
  );

  it.effect("REQ-214: an unknown proposal and a second review are refused with field-free tags, storing nothing", () =>
    Effect.gen(function* () {
      const unknown = ProposalId.make(uuid7());
      const before = yield* newestNumber;
      const notFound = yield* Effect.flip(reviewPrecedent({ review: review(unknown, true), by: finance() }));
      assert.instanceOf(notFound, ProposalNotFound);
      assert.deepStrictEqual(Object.keys(notFound), ["_tag"]);
      assert.strictEqual((yield* reviewRowsOf(unknown)).length, 0);
      assert.strictEqual((yield* eventsOfProposal(unknown)).length, 0);

      const { proposalId } = yield* proposeOne();
      yield* reviewPrecedent({ review: review(proposalId, false), by: finance() });
      const again = yield* Effect.flip(reviewPrecedent({ review: review(proposalId, true), by: finance() }));
      assert.instanceOf(again, ProposalReviewed);
      assert.deepStrictEqual(Object.keys(again), ["_tag"]);
      assert.strictEqual((yield* reviewRowsOf(proposalId)).length, 1);
      assert.strictEqual((yield* precedentRowsOf(proposalId)).length, 0);
      assert.strictEqual(yield* newestNumber, before);
    }).pipe(Effect.provide(env)),
  );

  it.effect("REQ-217: a precedent is read live as of a version: absent before it, present at and after it", () =>
    Effect.gen(function* () {
      const earlier = yield* nextVersion;
      const other = Kind.make("plain/r1");
      const { proposalId } = yield* proposeOne();
      const result = yield* reviewPrecedent({ review: review(proposalId, true), by: finance() });
      const committed = result.committed;
      if (committed === undefined) return assert.fail("the approval committed nothing");
      const later = yield* nextVersion;

      assert.notInclude(yield* readAt(earlier), committed.precedentId);
      assert.include(yield* readAt(committed.memoryVersionId), committed.precedentId);
      assert.include(yield* readAt(committed.memoryVersionId, KIND), committed.precedentId);
      assert.notInclude(yield* readAt(committed.memoryVersionId, other), committed.precedentId);
      assert.include(yield* readAt(later), committed.precedentId);
      assert.deepStrictEqual(yield* readAt(MemoryVersionId.make(uuid7())), []);

      const memory = yield* Memory;
      const read = (yield* memory.precedents({ memoryVersionId: committed.memoryVersionId })).find(
        (p) => p.precedentId === committed.precedentId,
      );
      assert.deepStrictEqual(read, {
        precedentId: committed.precedentId,
        kind: KIND,
        precedent: { policyRef: "r1", ruling: "Second-hand books count." },
      });
    }).pipe(Effect.provide(env)),
  );

  it.effect("AD-12: a retired precedent is read as of the versions before its retiring one only", () =>
    Effect.gen(function* () {
      const { proposalId } = yield* proposeOne();
      const result = yield* reviewPrecedent({ review: review(proposalId, true), by: finance() });
      const committed = result.committed;
      if (committed === undefined) return assert.fail("the approval committed nothing");
      const between = yield* nextVersion;
      const retiring = yield* nextVersion;
      const after = yield* nextVersion;
      // Retiring writes are story 59's; the column is set here to check the read alone.
      const db = yield* Db;
      yield* db
        .update(memoryPrecedents)
        .set({ retiredVersionId: retiring })
        .where(eq(memoryPrecedents.id, committed.precedentId));

      assert.include(yield* readAt(committed.memoryVersionId), committed.precedentId);
      assert.include(yield* readAt(between), committed.precedentId);
      assert.notInclude(yield* readAt(retiring), committed.precedentId);
      assert.notInclude(yield* readAt(after), committed.precedentId);
    }).pipe(Effect.provide(env)),
  );

  it.effect("REQ-272: a failing PrecedentCommitted leaves no review, version, precedent or event", () =>
    Effect.gen(function* () {
      const { jobId, proposalId } = yield* proposeOne().pipe(Effect.provide(env));
      const before = yield* newestNumber;
      const error = yield* Effect.flip(
        reviewPrecedent({ review: review(proposalId, true), by: finance() }).pipe(
          Effect.provide(envFailingOn("PrecedentCommitted")),
        ),
      );
      assert.instanceOf(error, RecordUnavailable);
      assert.deepStrictEqual(Object.keys(error), ["_tag"]);
      assert.strictEqual(yield* newestNumber, before);
      assert.strictEqual((yield* reviewRowsOf(proposalId)).length, 0);
      assert.strictEqual((yield* precedentRowsOf(proposalId)).length, 0);
      assert.deepStrictEqual(yield* eventsOfProposal(proposalId), [{ type: "PrecedentProposed", jobId }]);

      // The proposal is still open: the resend commits.
      const resent = yield* reviewPrecedent({ review: review(proposalId, true), by: finance() }).pipe(
        Effect.provide(env),
      );
      assert.isDefined(resent.committed);
    }),
  );

  it.effect("REQ-272: a failing PrecedentProposed leaves no proposal row and no event", () =>
    Effect.gen(function* () {
      const jobId = JobId.make(uuid7());
      const error = yield* Effect.flip(
        propose({
          jobId,
          runId: RunId.make(uuid7()),
          kind: KIND,
          precedent: { policyRef: "r1", ruling: "Second-hand books count." },
          key: { executionId: uuid7(), stepName: "propose-precedent" },
        }).pipe(Effect.provide(envFailingOn("PrecedentProposed"))),
      );
      assert.instanceOf(error, RecordUnavailable);
      assert.strictEqual((yield* proposalRowsOf(jobId)).length, 0);
      const db = yield* Db;
      assert.strictEqual((yield* db.select().from(events).where(eq(events.jobId, jobId))).length, 0);
    }),
  );

  it.effect("two approvals of different proposals at once get distinct consecutive version numbers", () =>
    Effect.gen(function* () {
      const a = yield* proposeOne();
      const b = yield* proposeOne();
      const before = yield* newestNumber;
      const [ra, rb] = yield* Effect.all(
        [
          reviewPrecedent({ review: review(a.proposalId, true), by: finance() }),
          reviewPrecedent({ review: review(b.proposalId, true), by: finance() }),
        ],
        { concurrency: "unbounded" },
      );
      if (ra.committed === undefined || rb.committed === undefined) return assert.fail("an approval committed nothing");
      const numbers = [
        yield* versionNumber(ra.committed.memoryVersionId),
        yield* versionNumber(rb.committed.memoryVersionId),
      ].sort();
      assert.deepStrictEqual(numbers, [before + 1, before + 2]);
    }).pipe(Effect.provide(env)),
  );

  it.effect("two reviews of one proposal at once: one is stored, the other is ProposalReviewed", () =>
    Effect.gen(function* () {
      const { proposalId } = yield* proposeOne();
      const results = yield* Effect.all(
        [
          Effect.result(reviewPrecedent({ review: review(proposalId, true), by: finance() })),
          Effect.result(reviewPrecedent({ review: review(proposalId, false), by: finance() })),
        ],
        { concurrency: "unbounded" },
      );
      const failures = results.filter((r) => r._tag === "Failure");
      assert.strictEqual(failures.length, 1);
      assert.instanceOf(failures[0]?._tag === "Failure" ? failures[0].failure : undefined, ProposalReviewed);
      assert.strictEqual((yield* reviewRowsOf(proposalId)).length, 1);
    }).pipe(Effect.provide(env)),
  );
});
