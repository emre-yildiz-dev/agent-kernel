import { foreignKey, jsonb, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { memoryMerges, memoryReviews, memoryVersions } from "./memory.js";
import { archiveSchema } from "./owners.js";

/**
 * The archive: originals a merge replaced (AD-12). No agent input is built from it. Each row keeps the version it was
 * committed in, the review that approved it, and the merge that replaced it, so a merged statement traces back to it.
 */
export const archivePrecedents = archiveSchema.table(
  "precedents",
  {
    /** The original precedent's id. */
    id: uuid("id").notNull(),
    kind: text("kind").notNull(),
    content: jsonb("content").notNull(),
    versionId: uuid("version_id").notNull(),
    reviewId: uuid("review_id").notNull(),
    mergeId: uuid("merge_id").notNull(),
    archivedAt: timestamp("archived_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  // Every constraint is prefixed `archived_precedents_`, so a refusal names this table and not `memory.precedents`.
  (t) => [
    primaryKey({ name: "archived_precedents_pkey", columns: [t.id] }),
    foreignKey({ name: "archived_precedents_version_fk", columns: [t.versionId], foreignColumns: [memoryVersions.id] }),
    foreignKey({ name: "archived_precedents_review_fk", columns: [t.reviewId], foreignColumns: [memoryReviews.id] }),
    foreignKey({ name: "archived_precedents_merge_fk", columns: [t.mergeId], foreignColumns: [memoryMerges.id] }),
  ],
);
