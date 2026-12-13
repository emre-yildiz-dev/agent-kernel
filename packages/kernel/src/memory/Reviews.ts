/**
 * The review store (story 75, REQ-293, REQ-215, AD-11, AD-17): the only writer of `memory.reviews`. A review is stored
 * with its producer, its reviewer and its verdict. The reviewer comes only from `by`, the session's principal or a
 * named kernel rule: no field of the `Review` payload is read for identity.
 *
 * Each write is one transaction that holds Record's append of `ReviewRecorded` and the row insert: Record's own
 * transaction becomes a savepoint inside it, so a refused row rolls the event back too. PostgreSQL refuses a review
 * whose reviewer is its producer (`reviews_reviewer_is_not_producer`); no check in this file stands in for it.
 *
 * Precedents, merges and promotions that cite a review are stories 57, 59 and 50. The constraint is detected by
 * `namesConstraint` (`settings/OperatorChanges.ts`), the kernel's one detector of a named constraint.
 */
import { Db } from "@kernel/db/Db";
import { memoryReviews } from "@kernel/db/schema/memory";
import type { Principal } from "@kernel/domain/api/session";
import { ReviewRecorded } from "@kernel/domain/events/memory";
import { ReviewId } from "@kernel/domain/ids";
import type { Review, ReviewSubject } from "@kernel/domain/messages/in/humanVerdict";
import { eq } from "drizzle-orm";
import { Cause, Context, DateTime, Effect, Layer, Option, Schema } from "effect";
import { Calendar } from "../calendar/Calendar.js";
import { EventRefused, RecordUnavailable } from "../record/errors.js";
import { type LogicalKey, Record } from "../record/Record.js";
import { namesConstraint } from "../settings/OperatorChanges.js";
import { MemoryUnavailable, ReviewerIsProducer } from "./errors.js";

/** A named kernel rule that reviews, `[a-z][a-z0-9-]*`. The stories that review by rule name their own. */
export const KernelRule = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*$/)).pipe(Schema.brand("KernelRule"));
export type KernelRule = typeof KernelRule.Type;

/** Who produced the reviewed output: a run or a person, as the event names it. */
export type Producer = ReviewRecorded["producer"];

/** Who reviewed it: a person or a named kernel rule, as the event names it. */
export type Reviewer = ReviewRecorded["reviewer"];

export interface RecordInput {
  /** The decoded payload. Only its subject, verdict and note are read. */
  readonly review: Review;
  /** Written by the calling story. */
  readonly producer: Producer;
  /** The session's principal, or a named kernel rule. The only source of the reviewer (AD-11, AD-17). */
  readonly by: Principal | KernelRule;
  /** A workflow step's key: a rerun returns the first review's id and stores nothing. */
  readonly key?: LogicalKey;
}

/** A stored review, mapped back to the event's tagged unions. */
export interface StoredReview {
  readonly reviewId: ReviewId;
  readonly subject: ReviewSubject;
  readonly producer: Producer;
  readonly reviewer: Reviewer;
  readonly approve: boolean;
  readonly note: Option.Option<string>;
}

export type RecordError = ReviewerIsProducer | EventRefused | RecordUnavailable | MemoryUnavailable;

export interface ReviewsShape {
  /** Stores the review and appends `ReviewRecorded`, in one transaction. Returns the review's id. */
  record(input: RecordInput): Effect.Effect<ReviewId, RecordError>;
  /** The review with this id, or none. */
  byId(id: ReviewId): Effect.Effect<Option.Option<StoredReview>, MemoryUnavailable>;
}

type Passed = EventRefused | RecordUnavailable;

const passes = (error: unknown): error is Passed => error instanceof EventRefused || error instanceof RecordUnavailable;

/**
 * The store's one narrowing point: the self-review refusal becomes `ReviewerIsProducer`, Record's tags pass through,
 * an interruption stays one, and every other failure or defect becomes `MemoryUnavailable` with its cause dropped (a
 * Drizzle error holds bound parameters).
 */
const seal = <A, E, R>(
  self: Effect.Effect<A, E, R>,
): Effect.Effect<A, Extract<E, Passed> | ReviewerIsProducer | MemoryUnavailable, R> =>
  Effect.catchCause(
    self,
    (cause): Effect.Effect<never, Extract<E, Passed> | ReviewerIsProducer | MemoryUnavailable> => {
      if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
      for (const reason of cause.reasons) {
        if (Cause.isFailReason(reason) && passes(reason.error)) {
          return Effect.fail(reason.error as Extract<E, Passed>);
        }
      }
      if (namesConstraint("reviews_reviewer_is_not_producer")(cause)) return Effect.fail(new ReviewerIsProducer());
      return Effect.fail(new MemoryUnavailable());
    },
  );

/** Every failure becomes `MemoryUnavailable`; an interruption stays one. The cause is dropped. */
const unavailable = <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, MemoryUnavailable, R> =>
  Effect.catchCause(self, (cause) =>
    Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.fail(new MemoryUnavailable()),
  );

type SubjectColumn = "precedent" | "merge" | "promotion";

const subjectColumnsOf = (subject: ReviewSubject): { readonly subject: SubjectColumn; readonly subjectId: string } => {
  switch (subject._tag) {
    case "Precedent":
      return { subject: "precedent", subjectId: subject.proposalId };
    case "Merge":
      return { subject: "merge", subjectId: subject.distillationId };
    case "StudentVersion":
      return { subject: "promotion", subjectId: subject.promotionId };
  }
};

const producerKeyOf = (producer: Producer): string =>
  producer._tag === "Run" ? `run:${producer.runId}` : `user:${producer.userId}`;

/** The reviewer, from `by` alone. */
const reviewerOf = (by: Principal | KernelRule): Reviewer =>
  typeof by === "string" ? { _tag: "Rule", rule: by } : { _tag: "User", userId: by.userId };

const reviewerKeyOf = (reviewer: Reviewer): string =>
  reviewer._tag === "Rule" ? `rule:${reviewer.rule}` : `user:${reviewer.userId}`;

/** A party key split at its first colon. */
const splitParty = (key: string): readonly [string, string] => {
  const at = key.indexOf(":");
  return at < 0 ? [key, ""] : [key.slice(0, at), key.slice(at + 1)];
};

/**
 * A stored producer key (`run:<id>`, `user:<id>`) as the event's union, undecoded; any other form (`bootstrap`) is
 * undefined, so a decode refuses it. Also read by the `memory` export (story 58).
 */
export const producerOfKey = (key: string) => {
  const [form, id] = splitParty(key);
  return form === "run" ? { _tag: "Run", runId: id } : form === "user" ? { _tag: "User", userId: id } : undefined;
};

/** A stored reviewer key (`user:<id>`, `rule:<name>`) as the event's union, undecoded; any other form is undefined. */
export const reviewerOfKey = (key: string) => {
  const [form, id] = splitParty(key);
  return form === "user" ? { _tag: "User", userId: id } : form === "rule" ? { _tag: "Rule", rule: id } : undefined;
};

export const makeReviews = Effect.gen(function* () {
  const db = yield* Db;
  const record = yield* Record;
  const calendar = yield* Calendar;

  const recordReview = (input: RecordInput) =>
    seal(
      db.transaction(() =>
        Effect.gen(function* () {
          const reviewId = ReviewId.make(Bun.randomUUIDv7());
          const reviewer = reviewerOf(input.by);
          // Built field by field: a field the caller added to the payload is never read.
          const subject = input.review.subject;
          const approve = input.review.approve;
          const note = input.review.note;
          const appended = yield* record.append({
            event: { _tag: "ReviewRecorded", reviewId, subject, producer: input.producer, reviewer, approve },
            ...(input.key === undefined ? {} : { key: input.key }),
          });
          if (!appended.appended) {
            const first = appended.stored.event as { readonly _tag: string; readonly reviewId?: ReviewId };
            if (first._tag !== "ReviewRecorded" || first.reviewId === undefined) return yield* new MemoryUnavailable();
            return first.reviewId;
          }
          const now = yield* calendar.now;
          yield* db.insert(memoryReviews).values({
            id: reviewId,
            ...subjectColumnsOf(subject),
            producer: producerKeyOf(input.producer),
            reviewer: reviewerKeyOf(reviewer),
            approve,
            reason: note ?? null,
            reviewedAt: DateTime.toDateUtc(now),
          });
          return reviewId;
        }),
      ),
    );

  /** The event's own Schema checks every id and form, so a row maps back only to a value the event could carry. */
  const decodeStored = Schema.decodeUnknownEffect(ReviewRecorded);

  const byId = (id: ReviewId) =>
    unavailable(
      Effect.gen(function* () {
        const rows = yield* db.select().from(memoryReviews).where(eq(memoryReviews.id, id));
        const row = rows[0];
        if (row === undefined) return Option.none<StoredReview>();
        const subject =
          row.subject === "precedent"
            ? { _tag: "Precedent", proposalId: row.subjectId }
            : row.subject === "merge"
              ? { _tag: "Merge", distillationId: row.subjectId }
              : row.subject === "promotion"
                ? { _tag: "StudentVersion", promotionId: row.subjectId }
                : undefined;
        const producer = producerOfKey(row.producer);
        const reviewer = reviewerOfKey(row.reviewer);
        // A row this store did not write (a `bootstrap` producer) does not map back: it fails the decode.
        const decoded = yield* decodeStored({
          _tag: "ReviewRecorded",
          reviewId: row.id,
          subject,
          producer,
          reviewer,
          approve: row.approve,
        });
        return Option.some<StoredReview>({
          reviewId: decoded.reviewId,
          subject: decoded.subject,
          producer: decoded.producer,
          reviewer: decoded.reviewer,
          approve: decoded.approve,
          note: Option.fromNullishOr(row.reason),
        });
      }),
    );

  return Reviews.of({ record: recordReview, byId });
});

export class Reviews extends Context.Service<Reviews, ReviewsShape>()("@kernel/kernel/memory/Reviews") {
  /** The store. Requires `Db`, `Record` and `Calendar`. */
  static readonly layer = Layer.effect(Reviews, makeReviews);
}
