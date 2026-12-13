/**
 * Merges (story 59, REQ-223, REQ-294, AD-11, AD-12, INV-5, INV-11): the start of a distillation and the commit of a
 * merge, and the record reads of a distillation that Memory, `distillation@1`, the Inbox and the export share. The
 * only writer of `archive.precedents`; nothing here reads it.
 *
 * - `startDistillation(kind)`: one transaction under `MEMORY_LOCK`. A kind has at most one open distillation (a
 *   `DistillationStarted` with no `MergeCommitted` or `DistillationAbandoned`): an open one is returned with
 *   `started: false`. Otherwise a new id (UUIDv7) and `DistillationStarted` naming the newest memory version, the base
 *   the distiller merges from. Never called inside `reviewPrecedent`'s transaction, which rolls back on its refusal.
 * - `commitMerge({ distillationId, reviewId, key })`: one transaction under `MEMORY_LOCK`, idempotent (the merge row
 *   exists: its version is returned). Every original the distiller run was handed must still be live in the newest
 *   version, else `LayerChanged` and nothing is stored. Then: a new memory version (number max + 1); the
 *   `memory.merges` row with its approving review; the merged precedent (id and source id the distillation id, review
 *   subject `merge`, content `mergedPrecedentOf`); each original retired by the new version and copied into the archive
 *   with its own version and review and the merge's id; and `MergeCommitted` under the step's key.
 *
 * Nothing is written to `memory.*` before the commit: the candidate memory version the replays read is an overlay
 * Memory resolves from the record (`Memory.ts`), with no `memory.versions` row, so no bundle can pin it and the layer
 * stays full until the commit.
 */
import { Db, type DbShape } from "@kernel/db/Db";
import { archivePrecedents } from "@kernel/db/schema/archive";
import { memoryMerges, memoryPrecedents, memoryVersions } from "@kernel/db/schema/memory";
import { events } from "@kernel/db/schema/record";
import {
  CitationChecked,
  DistillationAbandoned,
  DistillationReplayed,
  DistillationStarted,
  MergeCommitted,
} from "@kernel/domain/events/distillation";
import {
  DistillationId,
  type MemoryVersionId,
  MemoryVersionId as MemoryVersionIdSchema,
  PrecedentId,
  type ReviewId,
  RunId,
} from "@kernel/domain/ids";
import { DistillerProposal, MergedEntry, Precedent } from "@kernel/domain/proposals";
import { Kind } from "@kernel/domain/vocabulary";
import { and, asc, desc, eq, inArray, max, sql } from "drizzle-orm";
import { Cause, DateTime, Effect, Exit, Option, Schema } from "effect";
import { Calendar } from "../calendar/Calendar.js";
import { EventRefused, RecordUnavailable } from "../record/errors.js";
import type { PackEvent } from "../record/projection.js";
import { type LogicalKey, Record } from "../record/Record.js";
import { mergedPrecedentOf } from "../workflows/distillation/rules.js";
import { MemoryUnavailable } from "./errors.js";
import { MEMORY_LOCK } from "./proposals.js";
import { insertMemoryVersion } from "./versions.js";

/**
 * An original of the merge is no longer live in the newest memory version (another merge of the kind retired it).
 * Kernel-internal: `distillation@1` abandons the distillation as `layer-changed`. Nothing was stored.
 */
export class LayerChanged extends Schema.TaggedError<LayerChanged>()("LayerChanged", {}) {}

type Passed = EventRefused | RecordUnavailable | MemoryUnavailable | LayerChanged;

const passes = (error: unknown): error is Passed =>
  error instanceof EventRefused ||
  error instanceof RecordUnavailable ||
  error instanceof MemoryUnavailable ||
  error instanceof LayerChanged;

/** This file's one narrowing point: its tags and Record's pass through; anything else is `MemoryUnavailable`. */
const seal = <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, Extract<E, Passed> | MemoryUnavailable, R> =>
  Effect.catchCause(self, (cause): Effect.Effect<never, Extract<E, Passed> | MemoryUnavailable> => {
    if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
    for (const reason of cause.reasons) {
      if (Cause.isFailReason(reason) && passes(reason.error)) return Effect.fail(reason.error as Extract<E, Passed>);
    }
    return Effect.fail(new MemoryUnavailable());
  });

// ---------------------------------------------------------------------------------------------------------------------
// Record reads of one distillation.

const decodeStarted = Schema.decodeUnknownEffect(Schema.toCodecJson(DistillationStarted));
const decodeCited = Schema.decodeUnknownEffect(Schema.toCodecJson(CitationChecked));
const decodeReplayed = Schema.decodeUnknownEffect(Schema.toCodecJson(DistillationReplayed));
const decodeCommitted = Schema.decodeUnknownEffect(Schema.toCodecJson(MergeCommitted));
const decodeAbandoned = Schema.decodeUnknownEffect(Schema.toCodecJson(DistillationAbandoned));

/** The distillation's events, each the first of its type, with where `DistillationStarted` sits in the record. */
export interface DistillationFacts {
  readonly started?: {
    readonly event: DistillationStarted;
    readonly position: number;
    readonly workingDay: number;
    readonly executionId: string | null;
  };
  readonly cited?: CitationChecked;
  readonly replayed?: DistillationReplayed;
  readonly committed?: MergeCommitted;
  readonly abandoned?: DistillationAbandoned;
}

/** The distillation's events from the record, read on `db` (a caller's transaction, or the pool). */
export const distillationFactsOn = (db: DbShape, distillationId: string) =>
  Effect.gen(function* () {
    const rows = yield* db
      .select({
        type: events.type,
        payload: events.payload,
        position: events.position,
        workingDay: events.workingDay,
        executionId: events.executionId,
      })
      .from(events)
      .where(
        and(
          inArray(events.type, [
            "DistillationStarted",
            "CitationChecked",
            "DistillationReplayed",
            "MergeCommitted",
            "DistillationAbandoned",
          ]),
          sql`${events.payload}->>'distillationId' = ${distillationId}`,
        ),
      )
      .orderBy(asc(events.position));
    const first = (type: string) => rows.find((row) => row.type === type);
    const started = first("DistillationStarted");
    const cited = first("CitationChecked");
    const replayed = first("DistillationReplayed");
    const committed = first("MergeCommitted");
    const abandoned = first("DistillationAbandoned");
    const facts: {
      -readonly [K in keyof DistillationFacts]: DistillationFacts[K];
    } = {};
    if (started !== undefined) {
      facts.started = {
        event: yield* decodeStarted(started.payload),
        position: started.position,
        workingDay: started.workingDay,
        executionId: started.executionId,
      };
    }
    if (cited !== undefined) facts.cited = yield* decodeCited(cited.payload);
    if (replayed !== undefined) facts.replayed = yield* decodeReplayed(replayed.payload);
    if (committed !== undefined) facts.committed = yield* decodeCommitted(committed.payload);
    if (abandoned !== undefined) facts.abandoned = yield* decodeAbandoned(abandoned.payload);
    return facts as DistillationFacts;
  });

/** The distillation's events from the record. Any failure is `RecordUnavailable`. */
export const distillationFacts = (distillationId: string) =>
  Effect.gen(function* () {
    const db = yield* Db;
    return yield* distillationFactsOn(db, distillationId);
  }).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.fail(new RecordUnavailable()),
    ),
  );

/** What a distiller run was handed and how it ended, as its `RunStarted` and `RunEnded` recorded it. */
export interface DistillerRun {
  readonly runId: RunId;
  readonly kind: Kind;
  readonly memoryVersionId: MemoryVersionId;
  /** The originals, in the order the run was handed them. */
  readonly precedentIds: ReadonlyArray<PrecedentId>;
  /** The run's ending tag, when it ended. */
  readonly ending?: string;
  /** The run's proposal, when it ended `Proposed`: its statements may be empty (a declined merge). */
  readonly proposal?: DistillerProposal;
}

const RecordedInput = Schema.Struct({
  kind: Kind,
  memoryVersionId: MemoryVersionIdSchema,
  precedentIds: Schema.Array(PrecedentId),
});
const decodeInput = Schema.decodeUnknownEffect(Schema.toCodecJson(RecordedInput));
const decodeProposal = Schema.decodeUnknownEffect(Schema.toCodecJson(DistillerProposal));

/** The distiller run with this id, read on `db`; none when it has no `RunStarted` of the distiller. */
export const distillerRunOn = (db: DbShape, runId: string) =>
  Effect.gen(function* () {
    const rows = yield* db
      .select({ type: events.type, payload: events.payload })
      .from(events)
      .where(and(inArray(events.type, ["RunStarted", "RunEnded"]), sql`${events.payload}->>'runId' = ${runId}`))
      .orderBy(asc(events.position));
    const started = rows.find((row) => row.type === "RunStarted")?.payload as
      | { readonly identity?: unknown; readonly input?: unknown }
      | undefined;
    if (started === undefined || started.identity !== "distiller") return Option.none<DistillerRun>();
    const input = yield* decodeInput(started.input);
    const ended = rows.find((row) => row.type === "RunEnded")?.payload as
      | { readonly ending?: { readonly _tag?: unknown; readonly proposal?: unknown } }
      | undefined;
    const ending = typeof ended?.ending?._tag === "string" ? ended.ending._tag : undefined;
    const proposal = ending === "Proposed" ? yield* decodeProposal(ended?.ending?.proposal) : undefined;
    return Option.some<DistillerRun>({
      runId: RunId.make(runId),
      kind: input.kind,
      memoryVersionId: input.memoryVersionId,
      precedentIds: input.precedentIds,
      ...(ending === undefined ? {} : { ending }),
      ...(proposal === undefined ? {} : { proposal }),
    });
  });

/** The distiller run with this id. Any failure is `RecordUnavailable`. */
export const distillerRun = (runId: string) =>
  Effect.gen(function* () {
    const db = yield* Db;
    return yield* distillerRunOn(db, runId);
  }).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.fail(new RecordUnavailable()),
    ),
  );

/** The merged entry of a proposal that has statements; none for a declined (empty) one. */
export const mergedEntryOf = (proposal: DistillerProposal): Option.Option<MergedEntry> => {
  const decoded = Schema.decodeUnknownExit(MergedEntry)(proposal);
  return Exit.isSuccess(decoded) ? Option.some(decoded.value) : Option.none();
};

// ---------------------------------------------------------------------------------------------------------------------
// Writes.

/** What `startDistillation` returns: the distillation's id, and whether this call started it. */
export interface DistillationStart {
  readonly distillationId: DistillationId;
  readonly started: boolean;
}

/** The open distillation of `kind`, if any: started, neither committed nor abandoned. */
const openOf = (db: DbShape, kind: Kind) =>
  Effect.map(
    db
      .select({ id: sql<string>`${events.payload}->>'distillationId'` })
      .from(events)
      .where(
        and(
          eq(events.type, "DistillationStarted"),
          sql`${events.payload}->>'kind' = ${kind}`,
          sql`NOT EXISTS (SELECT 1 FROM ${events} AS ended WHERE ended.type IN ('MergeCommitted', 'DistillationAbandoned') AND ended.payload->>'distillationId' = ${events.payload}->>'distillationId')`,
        ),
      )
      .orderBy(desc(events.position))
      .limit(1),
    (rows) => rows[0]?.id,
  );

/** Starts a distillation of `kind`, or returns the open one. See the module's doc. */
export const startDistillation = (kind: Kind) =>
  seal(
    Effect.gen(function* () {
      const db = yield* Db;
      const record = yield* Record;
      return yield* db.transaction(() =>
        Effect.gen(function* () {
          yield* db.execute(sql`select pg_advisory_xact_lock(${sql.raw(String(MEMORY_LOCK))})`);
          const open = yield* openOf(db, kind);
          if (open !== undefined) {
            return { distillationId: DistillationId.make(open), started: false } satisfies DistillationStart;
          }
          const [newest] = yield* db
            .select({ id: memoryVersions.id })
            .from(memoryVersions)
            .orderBy(desc(memoryVersions.number))
            .limit(1);
          if (newest === undefined) return yield* new MemoryUnavailable();
          const distillationId = DistillationId.make(Bun.randomUUIDv7());
          const event: DistillationStarted = {
            _tag: "DistillationStarted",
            distillationId,
            kind,
            memoryVersionId: MemoryVersionIdSchema.make(newest.id),
          };
          yield* record.append({ event: event as PackEvent });
          return { distillationId, started: true } satisfies DistillationStart;
        }),
      );
    }),
  );

export interface CommitMergeInput {
  readonly distillationId: DistillationId;
  /** The approving review of the merge: finance's, or the kernel rule `replay-unchanged`. */
  readonly reviewId: ReviewId;
  /** The workflow step's key: `MergeCommitted` is appended under it. */
  readonly key: LogicalKey;
}

/** What a commit stored: the merge's memory version and the archived originals. */
export interface MergeCommit {
  readonly memoryVersionId: MemoryVersionId;
  readonly archivedPrecedentIds: ReadonlyArray<PrecedentId>;
}

const decodePrecedent = Schema.decodeUnknownEffect(Precedent);

/** Commits a merge. See the module's doc. */
export const commitMerge = (input: CommitMergeInput) =>
  seal(
    Effect.gen(function* () {
      const db = yield* Db;
      const record = yield* Record;
      const calendar = yield* Calendar;
      return yield* db.transaction(() =>
        Effect.gen(function* () {
          yield* db.execute(sql`select pg_advisory_xact_lock(${sql.raw(String(MEMORY_LOCK))})`);
          const [existing] = yield* db
            .select({ versionId: memoryMerges.versionId })
            .from(memoryMerges)
            .where(eq(memoryMerges.id, input.distillationId));
          if (existing !== undefined) {
            const archived = yield* db
              .select({ id: memoryPrecedents.id })
              .from(memoryPrecedents)
              .where(eq(memoryPrecedents.retiredVersionId, existing.versionId));
            return {
              memoryVersionId: MemoryVersionIdSchema.make(existing.versionId),
              archivedPrecedentIds: archived.map((row) => PrecedentId.make(row.id)),
            } satisfies MergeCommit;
          }

          const facts = yield* distillationFactsOn(db, input.distillationId);
          const started = facts.started?.event;
          const cited = facts.cited;
          if (started === undefined || cited === undefined || !cited.passed) return yield* new MemoryUnavailable();
          const run = yield* distillerRunOn(db, cited.runId);
          if (Option.isNone(run) || run.value.proposal === undefined) return yield* new MemoryUnavailable();
          const entry = mergedEntryOf(run.value.proposal);
          if (Option.isNone(entry)) return yield* new MemoryUnavailable();
          const ids = run.value.precedentIds;
          if (ids.length === 0) return yield* new MemoryUnavailable();

          const rows = yield* db
            .select()
            .from(memoryPrecedents)
            .where(inArray(memoryPrecedents.id, [...ids]));
          const byId = new Map(rows.map((row) => [row.id, row]));
          const originals = ids.map((id) => byId.get(id));
          if (originals.some((row) => row === undefined || row.retiredVersionId !== null)) {
            return yield* new LayerChanged();
          }
          const live = originals as ReadonlyArray<(typeof rows)[number]>;
          const precedents = yield* Effect.forEach(live, (row) => {
            const content = row.content as { readonly policyRef?: unknown; readonly ruling?: unknown };
            return Effect.map(
              decodePrecedent({ policyRef: content.policyRef, ruling: content.ruling }),
              (precedent) => ({
                precedent,
              }),
            );
          });

          const [top] = yield* db.select({ number: max(memoryVersions.number) }).from(memoryVersions);
          const workingDay = yield* calendar.workingDay;
          const memoryVersionId = yield* insertMemoryVersion(db, { number: (top?.number ?? 0) + 1, workingDay });
          const now = DateTime.toDateUtc(yield* calendar.now);
          yield* db.insert(memoryMerges).values({
            id: input.distillationId,
            kind: started.kind,
            versionId: memoryVersionId,
            reviewId: input.reviewId,
            committedAt: now,
          });
          yield* db.insert(memoryPrecedents).values({
            id: input.distillationId,
            kind: started.kind,
            content: mergedPrecedentOf(entry.value.statements, precedents),
            versionId: memoryVersionId,
            reviewId: input.reviewId,
            reviewSubject: "merge",
            sourceId: input.distillationId,
            reviewApprove: true,
            committedAt: now,
          });
          yield* db
            .update(memoryPrecedents)
            .set({ retiredVersionId: memoryVersionId })
            .where(inArray(memoryPrecedents.id, [...ids]));
          yield* db.insert(archivePrecedents).values(
            live.map((row) => ({
              id: row.id,
              kind: row.kind,
              content: row.content,
              versionId: row.versionId,
              reviewId: row.reviewId,
              mergeId: input.distillationId,
              archivedAt: now,
            })),
          );
          const [firstId, ...restIds] = ids;
          const event: MergeCommitted = {
            _tag: "MergeCommitted",
            distillationId: input.distillationId,
            memoryVersionId,
            reviewId: input.reviewId,
            archivedPrecedentIds: [firstId as PrecedentId, ...restIds],
          };
          yield* record.append({ event: event as PackEvent, key: input.key });
          return { memoryVersionId, archivedPrecedentIds: ids } satisfies MergeCommit;
        }),
      );
    }),
  );
