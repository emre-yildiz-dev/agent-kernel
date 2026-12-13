/**
 * The judged-pool projection (story 40, REQ-170, AD-2, AD-14): a cache of story 37's `judgedPool` rule, one row per
 * judged job. Append and rebuild share this fold. It runs after the jobs projection, so on `VerdictReceived` the job's
 * `projection.jobs` row is current: a job without a kind is left out, as the rule leaves it out; otherwise the row
 * holds the kind, the verdict, its outcome against the issued decision (`agree`, `reversed` or `counted-error`, from
 * `rules/outcome`), or null when the job has no issued decision, and the verdict's working day. A later verdict on the
 * same job replaces the row, as the rule keeps a job's latest verdict.
 *
 * `judgedPoolOf` reads the pool of one kind in the rolling window (asOf − windowDays, asOf], newest verdict first:
 * by judged day, then by the record position of the verdict, the rule's order.
 */
import { Db } from "@kernel/db/Db";
import { jobs, judgedPool } from "@kernel/db/schema/projection";
import { events } from "@kernel/db/schema/record";
import type { JobId } from "@kernel/domain/ids";
import type { Kind } from "@kernel/domain/vocabulary";
import { and, desc, eq, gt, lte, sql } from "drizzle-orm";
import { Effect } from "effect";
import { Pack } from "../pack.js";
import { outcome } from "../rules/outcome.js";
import { narrow, unavailable } from "./errors.js";
import type { Projection, StoredEvent } from "./projection.js";

/** A pool row's outcome: the verdict against the issued decision. */
export type PoolOutcome = "agree" | "reversed" | "counted-error";

/** One row of a kind's judged pool. `outcome` is null for a job judged without an issued decision. */
export interface JudgedPoolRow {
  readonly jobId: JobId;
  readonly kind: Kind;
  readonly verdict: string;
  readonly outcome: PoolOutcome | null;
  readonly judgedDay: number;
}

/** Which kind, which window, as of which working day. Every day is a working day. */
export interface JudgedPoolQuery {
  readonly kind: Kind;
  /** The rolling window, in working days. */
  readonly windowDays: number;
  readonly asOf: number;
}

const apply = Effect.fnUntraced(function* (stored: StoredEvent) {
  const event = stored.event;
  if (event._tag !== "VerdictReceived") return;
  const db = yield* Db;
  const pack = yield* Pack;
  const [job] = yield* db
    .select({ kind: jobs.kind, decision: jobs.decision })
    .from(jobs)
    .where(eq(jobs.jobId, event.jobId));
  if (job === undefined || job.kind === null) return;
  let judged: PoolOutcome | null = null;
  if (job.decision !== null) {
    // Throws on a value outside the pack's outcome set: a defect, narrowed to `RecordUnavailable`.
    const verdictOutcome = outcome(pack, job.decision as never, event.verdict as never);
    judged = verdictOutcome._tag === "Agree" ? "agree" : verdictOutcome.counted ? "counted-error" : "reversed";
  }
  const row = { kind: job.kind, verdict: event.verdict, outcome: judged, judgedDay: stored.workingDay };
  yield* db
    .insert(judgedPool)
    .values({ jobId: event.jobId, ...row })
    .onConflictDoUpdate({ target: judgedPool.jobId, set: row });
});

export const judgedPoolProjection: Projection = {
  name: "judged_pool",
  apply: (stored) => narrow(apply(stored)),
  clear: unavailable(Db.use((db) => db.delete(judgedPool))),
};

/** The record position of the job's latest verdict: the tie-break on a judged day. */
const verdictPosition = sql`(SELECT max(${events.position}) FROM ${events} WHERE ${events.jobId} = ${judgedPool.jobId} AND ${events.type} = 'VerdictReceived')`;

/** The judged pool of `query.kind`: its rows judged on a working day in (asOf − windowDays, asOf], newest first. */
export const judgedPoolOf = (query: JudgedPoolQuery) =>
  unavailable(
    Effect.gen(function* () {
      const db = yield* Db;
      const rows = yield* db
        .select()
        .from(judgedPool)
        .where(
          and(
            eq(judgedPool.kind, query.kind),
            gt(judgedPool.judgedDay, query.asOf - query.windowDays),
            lte(judgedPool.judgedDay, query.asOf),
          ),
        )
        .orderBy(desc(judgedPool.judgedDay), desc(verdictPosition));
      return rows.map(
        (row): JudgedPoolRow => ({
          jobId: row.jobId as JobId,
          kind: row.kind as Kind,
          verdict: row.verdict,
          // Only this projection writes the column, with one of the three values or null.
          outcome: row.outcome as PoolOutcome | null,
          judgedDay: row.judgedDay,
        }),
      );
    }),
  );

/** Every kind's judged pool in a window, as of a record position. */
export interface JudgedPoolAsOfQuery {
  readonly windowDays: number;
  readonly asOf: number;
  /** Only rows whose latest verdict sits at or below this record position (story 50: the promotion's request). */
  readonly upToPosition: number;
}

/**
 * The judged pool of every kind in (asOf − windowDays, asOf], as of `upToPosition`: a row whose latest verdict was
 * appended after that position is left out, so an order fixed as of a request is the same on every read (story 50,
 * REQ-388). Newest first per kind, as {@link judgedPoolOf} orders it.
 */
export const judgedPoolAsOf = (query: JudgedPoolAsOfQuery) =>
  unavailable(
    Effect.gen(function* () {
      const db = yield* Db;
      const rows = yield* db
        .select()
        .from(judgedPool)
        .where(
          and(
            gt(judgedPool.judgedDay, query.asOf - query.windowDays),
            lte(judgedPool.judgedDay, query.asOf),
            sql`${verdictPosition} <= ${query.upToPosition}`,
          ),
        )
        .orderBy(desc(judgedPool.judgedDay), desc(verdictPosition));
      return rows.map(
        (row): JudgedPoolRow => ({
          jobId: row.jobId as JobId,
          kind: row.kind as Kind,
          verdict: row.verdict,
          outcome: row.outcome as PoolOutcome | null,
          judgedDay: row.judgedDay,
        }),
      );
    }),
  );
