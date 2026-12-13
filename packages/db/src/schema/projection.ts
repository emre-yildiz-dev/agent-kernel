import { bigint, boolean, integer, primaryKey, text, unique, uuid } from "drizzle-orm/pg-core";
import { projectionSchema } from "./owners.js";

/**
 * Projections: caches of the record that Record updates in the append transaction and that can be rebuilt from the
 * record. No foreign keys to events. `last_position` is the position of the last event folded in.
 */

export const jobs = projectionSchema.table("jobs", {
  jobId: uuid("job_id").primaryKey(),
  submitterId: uuid("submitter_id").notNull(),
  imageId: text("image_id").notNull(),
  receivedDay: integer("received_day").notNull(),
  status: text("status").notNull(),
  kind: text("kind"),
  level: text("level"),
  decision: text("decision"),
  decidedDay: integer("decided_day"),
  lastPosition: bigint("last_position", { mode: "number" }).notNull(),
});

export const ladder = projectionSchema.table("ladder", {
  kind: text("kind").primaryKey(),
  earned: boolean("earned").notNull().default(false),
  changedDay: integer("changed_day"),
  lastPosition: bigint("last_position", { mode: "number" }).notNull(),
});

export const judgedPool = projectionSchema.table("judged_pool", {
  jobId: uuid("job_id").primaryKey(),
  kind: text("kind").notNull(),
  verdict: text("verdict").notNull(),
  outcome: text("outcome"),
  judgedDay: integer("judged_day").notNull(),
});

/**
 * Energy by working day, kind, level and purpose. Kind and level are null for a job rejected before them, so the four
 * dimensions are unique with NULLS NOT DISTINCT instead of a primary key.
 */
export const energy = projectionSchema.table(
  "energy",
  {
    workingDay: integer("working_day").notNull(),
    kind: text("kind"),
    level: text("level"),
    purpose: text("purpose").notNull(),
    decisions: integer("decisions").notNull(),
    calls: integer("calls").notNull(),
    costMicroUsd: bigint("cost_micro_usd", { mode: "number" }).notNull(),
  },
  (t) => [unique("energy_dimensions").on(t.workingDay, t.kind, t.level, t.purpose).nullsNotDistinct()],
);

/** The finance queue of a working day, as drawn. */
export const queue = projectionSchema.table(
  "queue",
  {
    workingDay: integer("working_day").notNull(),
    jobId: uuid("job_id").notNull(),
    position: integer("position").notNull(),
    stratum: text("stratum").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workingDay, t.jobId] }),
    unique("queue_working_day_position").on(t.workingDay, t.position),
  ],
);
