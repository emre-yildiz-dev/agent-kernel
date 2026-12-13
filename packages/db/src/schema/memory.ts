import { sql } from "drizzle-orm";
import { boolean, check, foreignKey, index, integer, jsonb, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { memorySchema } from "./owners.js";
import { partyCheck } from "./parties.js";

/**
 * Memory: versions, proposals, reviews, precedents and merges (AD-11, AD-12). Only Memory writes here. Every id is a
 * UUIDv7 minted by the app; no id has a default.
 *
 * A precedent, a merge or a promotion (`settings.promotions`) holds an approving review of its own subject through one
 * composite foreign key: `(review_id, review_subject, <subject id>, review_approve)` references
 * `reviews (id, subject, subject_id, approve)`, and `review_approve` is NOT NULL and CHECKed true. Every column of that
 * key is NOT NULL, so no row can skip it (need 04b).
 */

/** Each commit to memory makes a new version. A bundle version pins one (AD-12). */
export const memoryVersions = memorySchema.table(
  "versions",
  {
    id: uuid("id").primaryKey(),
    number: integer("number").notNull(),
    workingDay: integer("working_day").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (t) => [unique("versions_number_key").on(t.number), check("versions_number", sql`${t.number} >= 1`)],
);

/** A precedent a teacher run proposed while deciding a job. Its content is pack content. */
export const memoryProposals = memorySchema.table(
  "proposals",
  {
    id: uuid("id").primaryKey(),
    kind: text("kind").notNull(),
    jobId: uuid("job_id").notNull(),
    producer: text("producer").notNull(),
    content: jsonb("content").notNull(),
    proposedAt: timestamp("proposed_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (t) => [check("proposals_producer_party", partyCheck(t.producer, ["run"]))],
);

/**
 * A review of a proposal (`precedent`), a merge or a promotion. The reviewer is a person or a named kernel rule and
 * never the producer (AD-11). A subject may have several reviews; the unique key exists only for the approving-review
 * foreign keys.
 */
export const memoryReviews = memorySchema.table(
  "reviews",
  {
    id: uuid("id").primaryKey(),
    subject: text("subject").notNull(),
    /** The proposal id, the merge id or the promotion id. */
    subjectId: uuid("subject_id").notNull(),
    producer: text("producer").notNull(),
    reviewer: text("reviewer").notNull(),
    approve: boolean("approve").notNull(),
    reason: text("reason"),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (t) => [
    check("reviews_subject", sql`${t.subject} IN ('precedent', 'merge', 'promotion')`),
    check("reviews_producer_party", partyCheck(t.producer, ["user", "run", "bootstrap"])),
    check("reviews_reviewer_party", partyCheck(t.reviewer, ["user", "rule"])),
    check("reviews_reviewer_is_not_producer", sql`${t.reviewer} <> ${t.producer}`),
    unique("reviews_approval_key").on(t.id, t.subject, t.subjectId, t.approve),
  ],
);

/**
 * A merge by the distiller. Its id is the distillation id. The merged entry's statements, each with its source ids,
 * live in the merged precedent's `content`.
 */
export const memoryMerges = memorySchema.table(
  "merges",
  {
    id: uuid("id").primaryKey(),
    kind: text("kind").notNull(),
    versionId: uuid("version_id").notNull(),
    reviewId: uuid("review_id").notNull(),
    reviewSubject: text("review_subject").notNull().default("merge"),
    reviewApprove: boolean("review_approve").notNull().default(true),
    committedAt: timestamp("committed_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (t) => [
    check("merges_review_subject", sql`${t.reviewSubject} = 'merge'`),
    check("merges_review_approve", sql`${t.reviewApprove}`),
    foreignKey({ name: "merges_version_fk", columns: [t.versionId], foreignColumns: [memoryVersions.id] }),
    foreignKey({
      name: "merges_approving_review_fk",
      columns: [t.reviewId, t.reviewSubject, t.id, t.reviewApprove],
      foreignColumns: [memoryReviews.id, memoryReviews.subject, memoryReviews.subjectId, memoryReviews.approve],
    }),
  ],
);

/**
 * A precedent in memory, committed in a memory version and maybe retired by a later one (AD-12). A run reads it live as
 * of a pinned version: added at or before the pinned version's number, and not retired, or retired by a version whose
 * number is above the pinned one. `source_id` is the proposal id, or the merge id for a merged entry; its review is of
 * that subject.
 */
export const memoryPrecedents = memorySchema.table(
  "precedents",
  {
    id: uuid("id").primaryKey(),
    kind: text("kind").notNull(),
    content: jsonb("content").notNull(),
    versionId: uuid("version_id").notNull(),
    /** The version that retired it; null while it is live in the newest version. */
    retiredVersionId: uuid("retired_version_id"),
    reviewId: uuid("review_id").notNull(),
    reviewSubject: text("review_subject").notNull(),
    sourceId: uuid("source_id").notNull(),
    reviewApprove: boolean("review_approve").notNull().default(true),
    committedAt: timestamp("committed_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (t) => [
    check("precedents_review_subject", sql`${t.reviewSubject} IN ('precedent', 'merge')`),
    check("precedents_review_approve", sql`${t.reviewApprove}`),
    foreignKey({ name: "precedents_version_fk", columns: [t.versionId], foreignColumns: [memoryVersions.id] }),
    foreignKey({
      name: "precedents_retired_version_fk",
      columns: [t.retiredVersionId],
      foreignColumns: [memoryVersions.id],
    }),
    foreignKey({
      name: "precedents_approving_review_fk",
      columns: [t.reviewId, t.reviewSubject, t.sourceId, t.reviewApprove],
      foreignColumns: [memoryReviews.id, memoryReviews.subject, memoryReviews.subjectId, memoryReviews.approve],
    }),
    index("precedents_kind_version").on(t.kind, t.versionId),
  ],
);
