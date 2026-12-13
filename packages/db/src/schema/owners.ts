import { pgSchema } from "drizzle-orm/pg-core";

/**
 * One PostgreSQL schema per owner (architecture, conventions: Database). Only `record` and `projection` hold tables
 * so far; the others are created empty here and filled by the stories that own them.
 */

/** Record: the append-only events and the receipt images. */
export const recordSchema = pgSchema("record");
/** Record: caches rebuilt from the record. */
export const projectionSchema = pgSchema("projection");
/** Memory: precedents, versions, proposals, reviews. */
export const memorySchema = pgSchema("memory");
/** Memory: originals a merge replaced. No agent input is built from it. */
export const archiveSchema = pgSchema("archive");
/** Settings: operator changes, bundles, price lists, policy versions, the golden set. */
export const settingsSchema = pgSchema("settings");
/** Users, roles, sessions. */
export const authSchema = pgSchema("auth");
/** The durable engine's storage. */
export const clusterSchema = pgSchema("cluster");
/** The simulation's right answers. Only `packages/sim` reads it. */
export const simSchema = pgSchema("sim");
