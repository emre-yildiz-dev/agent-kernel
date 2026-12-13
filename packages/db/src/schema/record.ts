import { sql } from "drizzle-orm";
import { bigint, bytea, check, index, integer, jsonb, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { recordSchema } from "./owners.js";

/**
 * The record: every state change as one typed event. Append-only: a hand-written trigger refuses UPDATE, DELETE and
 * TRUNCATE (migration `append_only`, AD-2).
 */
export const events = recordSchema.table(
  "events",
  {
    /** UUIDv7, minted by the app. */
    id: uuid("id").primaryKey(),
    /** Append order. */
    position: bigint("position", { mode: "number" }).generatedAlwaysAsIdentity().notNull(),
    type: text("type").notNull(),
    jobId: uuid("job_id"),
    /** The workflow execution that appended it; with `stepName`, the logical key (AD-5). */
    executionId: text("execution_id"),
    stepName: text("step_name"),
    /** Set on model-call events only: each call is its own billed event. */
    callId: uuid("call_id"),
    workingDay: integer("working_day").notNull(),
    /** Real UTC time, stamped by Record (AD-15). No default. */
    recordedAt: timestamp("recorded_at", { withTimezone: true, mode: "date" }).notNull(),
    payload: jsonb("payload").notNull(),
  },
  (t) => [
    // A call event may carry its step too, so this only pairs execution and step.
    check("events_execution_step_pair", sql`(${t.executionId} IS NULL) = (${t.stepName} IS NULL)`),
    // A logical event is stored once per execution, step and type; a repeat is refused (AD-5 rule 5).
    uniqueIndex("events_logical_key")
      .on(t.executionId, t.stepName, t.type)
      .where(sql`${t.executionId} IS NOT NULL AND ${t.callId} IS NULL`),
    // A job holds at most one outcome (story 92, AD-4): the first `DecisionIssued` or `HandedOff` to commit wins.
    // `DecisionReversed` is a correction after the outcome, not a second one.
    uniqueIndex("events_one_outcome").on(t.jobId).where(sql`${t.type} IN ('DecisionIssued', 'HandedOff')`),
    // A model-call event is keyed by its call id, outside the logical key.
    uniqueIndex("events_call").on(t.callId, t.type).where(sql`${t.callId} IS NOT NULL`),
    index("events_job_position").on(t.jobId, t.position),
  ],
);

/**
 * Receipt images, stored once under the lowercase hex SHA-256 of their bytes (AD-22). The database checks the id
 * against the bytes. The same trigger as `events` refuses every change.
 */
export const images = recordSchema.table(
  "images",
  {
    id: text("id").primaryKey(),
    mediaType: text("media_type").notNull(),
    bytes: bytea("bytes").notNull(),
    storedAt: timestamp("stored_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (t) => [
    check("images_id_is_sha256", sql`${t.id} = encode(sha256(${t.bytes}), 'hex')`),
    check("images_media_type", sql`${t.mediaType} IN ('image/jpeg', 'image/png', 'image/webp')`),
  ],
);
