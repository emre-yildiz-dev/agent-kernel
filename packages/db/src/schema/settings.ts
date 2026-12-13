import { sql } from "drizzle-orm";
import { boolean, check, foreignKey, integer, jsonb, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { memoryReviews, memoryVersions } from "./memory.js";
import { settingsSchema } from "./owners.js";
import { partyCheck } from "./parties.js";

/**
 * Settings: operator changes and what they publish (AD-13). Current settings are the fold of applied changes. The
 * golden set and every plain setting are a change's `value`. Bundle, policy and price-list content is pack content.
 */

/** One operator change: who, when and why. `loosens` says whether it needs a second person. */
export const operatorChanges = settingsSchema.table(
  "operator_changes",
  {
    id: uuid("id").primaryKey(),
    setting: text("setting").notNull(),
    value: jsonb("value").notNull(),
    proposer: text("proposer").notNull(),
    why: text("why").notNull(),
    loosens: boolean("loosens").notNull(),
    workingDay: integer("working_day").notNull(),
    proposedAt: timestamp("proposed_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    appliedAt: timestamp("applied_at", { withTimezone: true, mode: "date" }),
  },
  (t) => [
    check("operator_changes_proposer_party", partyCheck(t.proposer, ["user", "bootstrap"])),
    check("operator_changes_why", sql`${t.why} <> ''`),
    // The target of the confirmation's foreign key, which copies the proposer to compare it with the confirmer.
    unique("operator_changes_id_proposer").on(t.id, t.proposer),
  ],
);

/** A second person's confirmation of a change. PostgreSQL refuses one by the change's proposer (AD-13). */
export const confirmations = settingsSchema.table(
  "confirmations",
  {
    changeId: uuid("change_id").primaryKey(),
    /** A copy of the change's proposer, held equal to it by the foreign key. */
    proposer: text("proposer").notNull(),
    confirmer: text("confirmer").notNull(),
    why: text("why").notNull(),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (t) => [
    check("confirmations_confirmer_party", partyCheck(t.confirmer, ["user"])),
    check("confirmations_confirmer_is_not_proposer", sql`${t.confirmer} <> ${t.proposer}`),
    foreignKey({
      name: "confirmations_change_proposer_fk",
      columns: [t.changeId, t.proposer],
      foreignColumns: [operatorChanges.id, operatorChanges.proposer],
    }),
  ],
);

/** A published bundle version. It pins one memory version (AD-12) and holds the student's model reference. */
export const bundleVersions = settingsSchema.table(
  "bundle_versions",
  {
    id: uuid("id").primaryKey(),
    number: integer("number").notNull(),
    memoryVersionId: uuid("memory_version_id").notNull(),
    changeId: uuid("change_id").notNull(),
    content: jsonb("content").notNull(),
    publishedAt: timestamp("published_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (t) => [
    unique("bundle_versions_number_key").on(t.number),
    check("bundle_versions_number", sql`${t.number} >= 1`),
    foreignKey({
      name: "bundle_versions_memory_version_fk",
      columns: [t.memoryVersionId],
      foreignColumns: [memoryVersions.id],
    }),
    foreignKey({ name: "bundle_versions_change_fk", columns: [t.changeId], foreignColumns: [operatorChanges.id] }),
  ],
);

/**
 * A signed promotion of a bundle version for the kinds that passed. It holds an approving review of its own id
 * (`memory.reviews`, subject `promotion`), as precedents and merges do.
 */
export const promotions = settingsSchema.table(
  "promotions",
  {
    id: uuid("id").primaryKey(),
    bundleVersionId: uuid("bundle_version_id").notNull(),
    kinds: text("kinds").array().notNull(),
    reviewId: uuid("review_id").notNull(),
    reviewSubject: text("review_subject").notNull().default("promotion"),
    reviewApprove: boolean("review_approve").notNull().default(true),
    signedAt: timestamp("signed_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (t) => [
    check("promotions_review_subject", sql`${t.reviewSubject} = 'promotion'`),
    check("promotions_review_approve", sql`${t.reviewApprove}`),
    foreignKey({
      name: "promotions_bundle_version_fk",
      columns: [t.bundleVersionId],
      foreignColumns: [bundleVersions.id],
    }),
    foreignKey({
      name: "promotions_approving_review_fk",
      columns: [t.reviewId, t.reviewSubject, t.id, t.reviewApprove],
      foreignColumns: [memoryReviews.id, memoryReviews.subject, memoryReviews.subjectId, memoryReviews.approve],
    }),
  ],
);

/** A policy version as received in a `PolicyVersion` message. */
export const policyVersions = settingsSchema.table(
  "policy_versions",
  {
    id: uuid("id").primaryKey(),
    content: jsonb("content").notNull(),
    sentBy: text("sent_by").notNull(),
    workingDay: integer("working_day").notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (t) => [check("policy_versions_sent_by_party", partyCheck(t.sentBy, ["user", "bootstrap"]))],
);

/** A price list, set by an operator change. Metered cost names its version (AD-9). */
export const priceLists = settingsSchema.table(
  "price_lists",
  {
    id: uuid("id").primaryKey(),
    changeId: uuid("change_id").notNull(),
    content: jsonb("content").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (t) => [foreignKey({ name: "price_lists_change_fk", columns: [t.changeId], foreignColumns: [operatorChanges.id] })],
);
