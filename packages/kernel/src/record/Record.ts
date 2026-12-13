/**
 * Record (story 13, AD-2, AD-5, AD-15, AD-22): the only writer of the `record` and `projection` schemas. An append
 * validates the event against the pack's events, stamps it with the Calendar's working day and the real UTC time,
 * stores it under its key and applies every projection, all in one transaction. Images are stored once under the
 * SHA-256 of their bytes.
 */
import { createHash } from "node:crypto";
import { Db } from "@kernel/db/Db";
import { events, images } from "@kernel/db/schema/record";
import { eventOf } from "@kernel/domain/events/index";
import { EventId, ImageId, JobId } from "@kernel/domain/ids";
import type { DomainPack } from "@kernel/domain/pack";
import { WorkingDay } from "@kernel/domain/vocabulary";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { Context, DateTime, Effect, Layer, Option, Schema } from "effect";
import { Calendar } from "../calendar/Calendar.js";
import { Pack } from "../pack.js";
import { EventRefused, narrow, OutcomeExists, RecordUnavailable, unavailable } from "./errors.js";
import type { PackEvent, Projection, StoredEvent } from "./projection.js";
import { projections as defaultProjections } from "./projections.js";

/**
 * The outcome events: a job holds at most one of them (story 92, AD-4). The partial unique index `events_one_outcome`
 * names the same two types. `DecisionReversed` is a correction after the outcome, not a second one.
 */
export const outcomeTypes = ["DecisionIssued", "HandedOff"] as const;

/** Whether an event type is an outcome. */
export const isOutcomeType = (type: string): boolean => (outcomeTypes as ReadonlyArray<string>).includes(type);

/** The image types Record stores (AD-22). */
export type ImageMediaType = "image/jpeg" | "image/png" | "image/webp";

/** The logical key of an event: the workflow execution and the step that append it (AD-5 rule 5). */
export interface LogicalKey {
  readonly executionId: string;
  readonly stepName: string;
}

/** What an append is handed. */
export interface AppendInput<P extends DomainPack = DomainPack> {
  readonly event: PackEvent<P>;
  /** The job, when the event names none itself (call events, `RunEnded`). Wins over the event's own. */
  readonly jobId?: JobId;
  /**
   * The execution and step. For a logical event it is the key: a repeat is ignored. A call event is keyed by its
   * call id instead; the key is still stored.
   */
  readonly key?: LogicalKey;
}

/** What an append returns: the stored event, and whether this call stored it or found it stored. */
export interface Appended<P extends DomainPack = DomainPack> {
  readonly stored: StoredEvent<P>;
  readonly appended: boolean;
}

export interface RecordShape<P extends DomainPack = DomainPack> {
  /**
   * Appends one event and applies every projection in one transaction. A repeat of a stored logical key or call id
   * stores nothing, applies nothing and returns the first event with `appended` false. An outcome (`DecisionIssued`,
   * `HandedOff`) for a job that already holds one stores nothing and fails `RecordUnavailable`: outcomes are appended
   * through `appendOutcome`.
   */
  append(input: AppendInput<P>): Effect.Effect<Appended<P>, EventRefused | RecordUnavailable>;
  /**
   * The same append, for an outcome (story 92, AD-4): when the job already holds an outcome under another key, it
   * stores nothing and fails `OutcomeExists`. The refusal aborts no transaction, so an outer one stays usable.
   */
  appendOutcome(input: AppendInput<P>): Effect.Effect<Appended<P>, EventRefused | OutcomeExists | RecordUnavailable>;
  /** A job's events in append order. */
  eventsOfJob(jobId: JobId): Effect.Effect<ReadonlyArray<StoredEvent<P>>, RecordUnavailable>;
  /** Stores the bytes once under their SHA-256 and returns that id. Storing the same bytes again changes nothing. */
  storeImage(bytes: Uint8Array, mediaType: ImageMediaType): Effect.Effect<ImageId, RecordUnavailable>;
  readImage(
    id: ImageId,
  ): Effect.Effect<
    Option.Option<{ readonly mediaType: ImageMediaType; readonly bytes: Uint8Array }>,
    RecordUnavailable
  >;
  /** Clears every projection and folds every event in again, in append order, in one transaction. */
  readonly rebuild: Effect.Effect<void, RecordUnavailable>;
}

type EventRow = typeof events.$inferSelect;

/** The job an event belongs to: the caller's, else the event's `jobId`, else its subject's when that is a job. */
const jobIdOf = (input: AppendInput): JobId | null => {
  if (input.jobId !== undefined) return input.jobId;
  const event = input.event as { readonly jobId?: unknown; readonly subject?: unknown };
  if (typeof event.jobId === "string") return event.jobId as JobId;
  const subject = event.subject as { readonly _tag?: unknown; readonly jobId?: unknown } | undefined;
  if (subject?._tag === "Job" && typeof subject.jobId === "string") return subject.jobId as JobId;
  return null;
};

/** The call id of a model-call event, or null. */
const callIdOf = (event: PackEvent): string | null => {
  const callId = (event as { readonly callId?: unknown }).callId;
  return typeof callId === "string" ? callId : null;
};

/**
 * The channel Record announces every appended event on (story 25, AD-20). The server listens on it; a notification
 * that never arrives loses nothing, since the next read of an export reads the record.
 */
export const RECORD_CHANNEL = "kernel_record";

/** What a notification carries: ids only, the event's and its job's when it has one (AD-20). */
export interface RecordNotification {
  readonly eventId: string;
  readonly jobId?: string;
}

/** The JSON payload of an appended event's notification. */
export const noticePayload = (stored: StoredEvent): string => {
  const notification: RecordNotification =
    stored.jobId === null ? { eventId: stored.id } : { eventId: stored.id, jobId: stored.jobId };
  return JSON.stringify(notification);
};

const sha256Hex = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** Builds Record over a projection list. Tests hand their own list; `Record.layer` hands the default one. */
export const makeRecord = (projectionList: ReadonlyArray<Projection>) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const calendar = yield* Calendar;
    const pack = yield* Pack;

    // A documented narrowing: a pack's event Schemas need no services, and the bare `DomainPack` types them as
    // `unknown`.
    const codec = Schema.toCodecJson(eventOf(pack)) as unknown as Schema.ConstraintCodec<PackEvent, unknown>;
    const encodeEvent = Schema.encodeUnknownEffect(codec);
    const decodeEvent = Schema.decodeUnknownEffect(codec);

    const provide = <A, E>(effect: Effect.Effect<A, E, Db | Pack>): Effect.Effect<A, E> =>
      effect.pipe(Effect.provideService(Db, db), Effect.provideService(Pack, pack));

    const storedOf = (row: EventRow) =>
      Effect.map(
        decodeEvent(row.payload),
        (event): StoredEvent => ({
          id: EventId.make(row.id),
          position: row.position,
          type: row.type,
          jobId: row.jobId === null ? null : JobId.make(row.jobId),
          executionId: row.executionId,
          stepName: row.stepName,
          callId: row.callId,
          workingDay: WorkingDay.make(row.workingDay),
          recordedAt: DateTime.fromDateUnsafe(row.recordedAt),
          event,
        }),
      );

    const applyAll = (stored: StoredEvent) =>
      Effect.forEach(projectionList, (projection) => provide(projection.apply(stored)), { discard: true });

    /**
     * After an insert that stored nothing. The untargeted `ON CONFLICT DO NOTHING` covers every unique index, so this
     * tells the cases apart, in order: the first event stored under the row's call key or logical key (a repeat);
     * else, for an outcome of a job that already holds one, `OutcomeExists` (`events_one_outcome`); else
     * `RecordUnavailable`. A concurrent loser waited for the winner's commit, and each statement here reads a new
     * snapshot, so the winner is seen.
     */
    const firstStored = (row: typeof events.$inferInsert) =>
      Effect.gen(function* () {
        const where =
          row.callId != null
            ? and(eq(events.callId, row.callId), eq(events.type, row.type))
            : row.executionId != null && row.stepName != null
              ? and(
                  eq(events.executionId, row.executionId),
                  eq(events.stepName, row.stepName),
                  eq(events.type, row.type),
                  isNull(events.callId),
                )
              : undefined;
        if (where !== undefined) {
          const rows = yield* db.select().from(events).where(where).limit(1);
          const first = rows[0];
          if (first !== undefined) return yield* storedOf(first);
        }
        if (isOutcomeType(row.type) && row.jobId != null) {
          const outcomes = yield* db
            .select({ id: events.id })
            .from(events)
            .where(and(eq(events.jobId, row.jobId), inArray(events.type, outcomeTypes)))
            .limit(1);
          if (outcomes.length > 0) return yield* new OutcomeExists();
        }
        return yield* new RecordUnavailable();
      });

    /**
     * Inserts the row, applies the projections and announces the event, inside the caller's transaction. The
     * `pg_notify` runs on the transaction's own connection, so PostgreSQL delivers it at commit and drops it on a
     * rollback (an outer transaction's included); a repeat that stored nothing announces nothing (story 25, AD-20).
     */
    const appendInTransaction = (row: typeof events.$inferInsert) =>
      Effect.gen(function* () {
        const inserted = yield* db.insert(events).values(row).onConflictDoNothing().returning();
        const first = inserted[0];
        if (first === undefined) return { stored: yield* firstStored(row), appended: false };
        const stored = yield* storedOf(first);
        yield* applyAll(stored);
        const announced = noticePayload(stored);
        yield* db.execute(sql`select pg_notify(${RECORD_CHANNEL}, ${announced})`);
        return { stored, appended: true };
      });

    const appendOutcome = (input: AppendInput) =>
      Effect.gen(function* () {
        const payload = yield* Effect.mapError(encodeEvent(input.event), () => new EventRefused());
        const type = (input.event as { readonly _tag: string })._tag;
        const workingDay = yield* calendar.workingDay;
        const now = yield* calendar.now;
        const row: typeof events.$inferInsert = {
          id: Bun.randomUUIDv7(),
          type,
          jobId: jobIdOf(input),
          executionId: input.key?.executionId ?? null,
          stepName: input.key?.stepName ?? null,
          callId: callIdOf(input.event),
          workingDay,
          recordedAt: DateTime.toDateUtc(now),
          payload,
        };
        return yield* narrow(db.transaction(() => appendInTransaction(row)));
      });

    const append = (input: AppendInput) =>
      Effect.catchTag(appendOutcome(input), "OutcomeExists", () => Effect.fail(new RecordUnavailable()));

    const eventsOfJob = (jobId: JobId) =>
      unavailable(
        Effect.gen(function* () {
          const rows = yield* db.select().from(events).where(eq(events.jobId, jobId)).orderBy(asc(events.position));
          return yield* Effect.forEach(rows, storedOf);
        }),
      );

    const storeImage = (bytes: Uint8Array, mediaType: ImageMediaType) =>
      unavailable(
        Effect.gen(function* () {
          const id = sha256Hex(bytes);
          yield* db
            .insert(images)
            .values({ id, mediaType, bytes: Buffer.from(bytes) })
            .onConflictDoNothing();
          return ImageId.make(id);
        }),
      );

    const readImage = (id: ImageId) =>
      unavailable(
        Effect.map(
          db.select({ mediaType: images.mediaType, bytes: images.bytes }).from(images).where(eq(images.id, id)),
          (rows) =>
            Option.map(Option.fromNullishOr(rows[0]), (row) => ({
              // The `images_media_type` CHECK admits only the three image types.
              mediaType: row.mediaType as ImageMediaType,
              bytes: new Uint8Array(row.bytes),
            })),
        ),
      );

    const rebuild = unavailable(
      db.transaction(() =>
        Effect.gen(function* () {
          // Waits for open appends and blocks new ones until commit, so no append's event escapes the re-fold.
          yield* db.execute(sql`LOCK TABLE record.events IN SHARE MODE`);
          yield* Effect.forEach(projectionList, (projection) => projection.clear, { discard: true }).pipe(
            Effect.provideService(Db, db),
          );
          const rows = yield* db.select().from(events).orderBy(asc(events.position));
          for (const row of rows) {
            yield* applyAll(yield* storedOf(row));
          }
        }),
      ),
    );

    return Record.of({ append, appendOutcome, eventsOfJob, storeImage, readImage, rebuild });
  });

export class Record extends Context.Service<Record, RecordShape>()("@kernel/kernel/record/Record") {
  /** Record over the default projection list. Requires `Db`, `Calendar` and `Pack`. */
  static readonly layer = Layer.effect(Record, makeRecord(defaultProjections));
}

/** Reads Record with the event types of the pack the process serves; the same narrowing as `packOf`. */
export const recordOf = <P extends DomainPack>(): Effect.Effect<RecordShape<P>, never, Record> =>
  Record.useSync((record) => record as unknown as RecordShape<P>);
