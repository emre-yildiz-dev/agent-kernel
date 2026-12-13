/**
 * Precedent proposals and their review (story 57, REQ-212, REQ-214, REQ-272, AD-11, AD-12, INV-11, INV-17): the only
 * writer of `memory.proposals`, and of `memory.versions` and `memory.precedents` after bootstrap. Plain effects over
 * `Db`, `Record` and `Calendar`, so the walk and the Inbox need no new service.
 *
 * `propose` records a teacher run's ruling: `PrecedentProposed` under the walk step's key and the proposal row, in one
 * transaction. A rerun under the same key stores nothing and returns the first proposal's id.
 *
 * `reviewPrecedent` reviews ONE proposal by its id, in one transaction under the memory lock: the proposal row is
 * locked, a proposal with no row or with a review already is refused, an approval whose kind already holds
 * `precedentCapacity` entries live in the newest version is refused as `MemoryAtCapacity` before anything is stored
 * (story 58, REQ-216; read after the lock, so two approvals at once cannot both take the last place), the review is
 * stored through story 75's `Reviews` (producer: the proposing run; reviewer: `by` alone), and on approval the next
 * memory version is inserted with the precedent and `PrecedentCommitted`. A memory version is recorded by
 * `PrecedentCommitted.memoryVersionId`; there is no version event. Record's appends are savepoints inside it, so a
 * failed append stores nothing at all.
 *
 * No read or list of pending proposals lives here: the `memory` export reads them (`outbox/memory.ts`, story 58).
 * Starting `distillation@1` on a refusal is story 59's.
 */
import { Db, type DbShape } from "@kernel/db/Db";
import { memoryPrecedents, memoryProposals, memoryReviews, memoryVersions } from "@kernel/db/schema/memory";
import type { Principal } from "@kernel/domain/api/session";
import type { PrecedentCommitted, PrecedentProposed } from "@kernel/domain/events/memory";
import { JobId, type MemoryVersionId, PrecedentId, ProposalId, type ReviewId, RunId } from "@kernel/domain/ids";
import type { Review, ReviewSubject } from "@kernel/domain/messages/in/humanVerdict";
import type { Precedent } from "@kernel/domain/proposals";
import { Kind } from "@kernel/domain/vocabulary";
import { and, count, eq, isNull, max, sql } from "drizzle-orm";
import { Cause, DateTime, Effect, Schema } from "effect";
import { Calendar } from "../calendar/Calendar.js";
import { EventRefused, RecordUnavailable } from "../record/errors.js";
import { type LogicalKey, Record } from "../record/Record.js";
import { latestApplied } from "../settings/Settings.js";
import { defaultSettingValues, SettingValues } from "../settings/SettingValues.js";
import {
  MemoryAtCapacity,
  MemoryUnavailable,
  ProposalNotFound,
  ProposalReviewed,
  ReviewerIsProducer,
} from "./errors.js";
import { makeReviews } from "./Reviews.js";
import { insertMemoryVersion } from "./versions.js";

/** The advisory lock every memory commit takes, so version numbers are consecutive and a proposal is reviewed once. */
export const MEMORY_LOCK = 5_700_057;

type Passed =
  | EventRefused
  | RecordUnavailable
  | MemoryUnavailable
  | ReviewerIsProducer
  | ProposalNotFound
  | ProposalReviewed
  | MemoryAtCapacity;

const passes = (error: unknown): error is Passed =>
  error instanceof EventRefused ||
  error instanceof RecordUnavailable ||
  error instanceof MemoryUnavailable ||
  error instanceof ReviewerIsProducer ||
  error instanceof ProposalNotFound ||
  error instanceof ProposalReviewed ||
  error instanceof MemoryAtCapacity;

/**
 * The one narrowing point of this file: Record's tags, the review store's tags and this file's own pass through, an
 * interruption stays one, and every other failure or defect becomes `MemoryUnavailable` with its cause dropped (a
 * Drizzle error holds bound parameters).
 */
const seal = <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, Extract<E, Passed> | MemoryUnavailable, R> =>
  Effect.catchCause(self, (cause): Effect.Effect<never, Extract<E, Passed> | MemoryUnavailable> => {
    if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
    for (const reason of cause.reasons) {
      if (Cause.isFailReason(reason) && passes(reason.error)) return Effect.fail(reason.error as Extract<E, Passed>);
    }
    return Effect.fail(new MemoryUnavailable());
  });

export interface ProposeInput {
  readonly jobId: JobId;
  /** The teacher run whose proposal carried the ruling: the proposal's producer. */
  readonly runId: RunId;
  readonly kind: Kind;
  readonly precedent: Precedent;
  /** The walk step's key: a rerun returns the first proposal's id and stores nothing. */
  readonly key: LogicalKey;
}

/** Appends `PrecedentProposed` and stores the proposal, in one transaction. Returns the proposal's id. */
export const propose = (input: ProposeInput) =>
  seal(
    Effect.gen(function* () {
      const db = yield* Db;
      const record = yield* Record;
      const calendar = yield* Calendar;
      return yield* db.transaction(() =>
        Effect.gen(function* () {
          const proposalId = ProposalId.make(Bun.randomUUIDv7());
          const event: PrecedentProposed = {
            _tag: "PrecedentProposed",
            proposalId,
            jobId: input.jobId,
            runId: input.runId,
            kind: input.kind,
            precedent: input.precedent,
          };
          const appended = yield* record.append({ event, jobId: input.jobId, key: input.key });
          if (!appended.appended) {
            const first = appended.stored.event;
            if (first._tag !== "PrecedentProposed") return yield* new MemoryUnavailable();
            return first.proposalId;
          }
          const now = yield* calendar.now;
          yield* db.insert(memoryProposals).values({
            id: proposalId,
            kind: input.kind,
            jobId: input.jobId,
            producer: `run:${input.runId}`,
            content: { policyRef: input.precedent.policyRef, ruling: input.precedent.ruling },
            proposedAt: DateTime.toDateUtc(now),
          });
          return proposalId;
        }),
      );
    }),
  );

/** A review whose subject is a precedent proposal. */
export type PrecedentReview = Review & { readonly subject: Extract<ReviewSubject, { readonly _tag: "Precedent" }> };

export interface ReviewPrecedentInput {
  /** The decoded payload. Its subject, verdict and note are read; nothing of it names the reviewer. */
  readonly review: PrecedentReview;
  /** The session's principal (AD-17). */
  readonly by: Principal;
}

/** What a review of a precedent stored: the review, and on approval the precedent and its memory version. */
export interface PrecedentReviewed {
  readonly reviewId: ReviewId;
  readonly committed?: { readonly precedentId: PrecedentId; readonly memoryVersionId: MemoryVersionId };
}

const runIdOf = (producer: string) =>
  producer.startsWith("run:") ? Effect.succeed(RunId.make(producer.slice(4))) : Effect.fail(new MemoryUnavailable());

const decodeCapacity = Schema.decodeUnknownEffect(SettingValues.fields.precedentCapacity);

/**
 * The `precedentCapacity` setting: its latest applied operator change, else the PoC default (20). Read inside a
 * caller's transaction, it reads that transaction's connection.
 */
export const precedentCapacity = (db: DbShape) =>
  Effect.gen(function* () {
    const row = yield* latestApplied(db, "precedentCapacity");
    return row === undefined ? defaultSettingValues.precedentCapacity : yield* decodeCapacity(row.value);
  });

/** The entries of a kind live in the newest memory version: no retiring version. */
const liveEntries = (db: DbShape, kind: Kind) =>
  Effect.map(
    db
      .select({ n: count() })
      .from(memoryPrecedents)
      .where(and(eq(memoryPrecedents.kind, kind), isNull(memoryPrecedents.retiredVersionId))),
    (rows) => rows[0]?.n ?? 0,
  );

/**
 * Reviews one precedent proposal: the review row and `ReviewRecorded`; on approval a new memory version (number max +
 * 1), the precedent citing it and its approving review, and `PrecedentCommitted`. All in one transaction.
 */
export const reviewPrecedent = (input: ReviewPrecedentInput) =>
  seal(
    Effect.gen(function* () {
      const db = yield* Db;
      const record = yield* Record;
      const calendar = yield* Calendar;
      const reviews = yield* makeReviews;
      const proposalId = input.review.subject.proposalId;
      return yield* db.transaction(() =>
        Effect.gen(function* () {
          yield* db.execute(sql`select pg_advisory_xact_lock(${sql.raw(String(MEMORY_LOCK))})`);
          const proposals = yield* db
            .select()
            .from(memoryProposals)
            .where(eq(memoryProposals.id, proposalId))
            .for("update");
          const proposal = proposals[0];
          if (proposal === undefined) return yield* new ProposalNotFound();
          const earlier = yield* db
            .select({ id: memoryReviews.id })
            .from(memoryReviews)
            .where(and(eq(memoryReviews.subject, "precedent"), eq(memoryReviews.subjectId, proposalId)))
            .limit(1);
          if (earlier.length > 0) return yield* new ProposalReviewed();

          if (input.review.approve) {
            if ((yield* liveEntries(db, Kind.make(proposal.kind))) >= (yield* precedentCapacity(db)))
              return yield* new MemoryAtCapacity();
          }

          const runId = yield* runIdOf(proposal.producer);
          const reviewId = yield* reviews.record({
            review: input.review,
            producer: { _tag: "Run", runId },
            by: input.by,
          });
          if (!input.review.approve) return { reviewId } satisfies PrecedentReviewed;

          const [top] = yield* db.select({ number: max(memoryVersions.number) }).from(memoryVersions);
          const workingDay = yield* calendar.workingDay;
          const memoryVersionId = yield* insertMemoryVersion(db, { number: (top?.number ?? 0) + 1, workingDay });
          const precedentId = PrecedentId.make(Bun.randomUUIDv7());
          const kind = Kind.make(proposal.kind);
          const now = yield* calendar.now;
          yield* db.insert(memoryPrecedents).values({
            id: precedentId,
            kind,
            content: proposal.content,
            versionId: memoryVersionId,
            reviewId,
            reviewSubject: "precedent",
            sourceId: proposalId,
            reviewApprove: true,
            committedAt: DateTime.toDateUtc(now),
          });
          const event: PrecedentCommitted = {
            _tag: "PrecedentCommitted",
            precedentId,
            proposalId,
            reviewId,
            kind,
            memoryVersionId,
          };
          yield* record.append({ event, jobId: JobId.make(proposal.jobId) });
          return { reviewId, committed: { precedentId, memoryVersionId } } satisfies PrecedentReviewed;
        }),
      );
    }),
  );
