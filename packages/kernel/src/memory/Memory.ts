/**
 * The Memory read (stories 12 and 57, REQ-080, REQ-217, AD-12, INV-12): the precedents live as of one memory version,
 * the version a bundle pins. A precedent is live as of version v when the version that added it has a number at most
 * v's, and it has no retiring version or its retiring version's number is above v's. Writes are `proposals.ts` and
 * `merges.ts`.
 *
 * A merged precedent (story 59) is read as one precedent: its stored content's `policyRef` and `ruling`, never its
 * `statements`.
 *
 * The candidate memory version (story 59, REQ-221, REQ-438): an id with no `memory.versions` row that a passed
 * `CitationChecked.candidateMemoryVersionId` names resolves from the record as an overlay: the precedents of the
 * distillation's base version (its `DistillationStarted`), with the distiller run's originals (its `RunStarted`'s
 * `precedentIds`) left out of the distilled kind and one precedent added in their place, id the distillation id,
 * built by `mergedPrecedentOf` from the run's proposal. Other kinds read as the base version. Nothing is written for
 * it, so no bundle can pin it (the bundle's foreign key) and the capacity check never counts it. Any other unknown id
 * reads empty.
 */
import { Db } from "@kernel/db/Db";
import { memoryPrecedents, memoryVersions } from "@kernel/db/schema/memory";
import { events } from "@kernel/db/schema/record";
import { type MemoryVersionId, PrecedentId } from "@kernel/domain/ids";
import { Precedent } from "@kernel/domain/proposals";
import { Kind } from "@kernel/domain/vocabulary";
import { and, asc, eq, gt, isNull, lte, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { mergedPrecedentOf } from "../workflows/distillation/rules.js";
import { distillationFactsOn, distillerRunOn, mergedEntryOf } from "./merges.js";

/** One precedent of a memory version. */
export interface StoredPrecedent {
  readonly precedentId: PrecedentId;
  readonly kind: Kind;
  readonly precedent: Precedent;
}

const added = alias(memoryVersions, "added");
const retired = alias(memoryVersions, "retired");
const pinned = alias(memoryVersions, "pinned");

/** A stored row maps back only through the Schemas the commit wrote it with. */
const decodeRow = Schema.decodeUnknownEffect(
  Schema.Struct({ precedentId: PrecedentId, kind: Kind, precedent: Precedent }),
);

export class Memory extends Context.Service<
  Memory,
  {
    /** The precedents live as of a memory version, of one kind when a kind is named. */
    precedents(a: {
      readonly memoryVersionId: MemoryVersionId;
      readonly kind?: Kind;
    }): Effect.Effect<ReadonlyArray<StoredPrecedent>>;
  }
>()("@kernel/kernel/memory/Memory") {
  /** A memory with no precedent in any version. */
  static readonly empty: Layer.Layer<Memory> = Layer.succeed(
    Memory,
    Memory.of({ precedents: () => Effect.succeed([]) }),
  );

  /**
   * The live memory over `memory.precedents`. An unknown version reads as empty. A database failure, or a row that
   * does not map back, dies: the step that reads it seals the defect to a tag (AD-18).
   */
  static readonly layer: Layer.Layer<Memory, never, Db> = Layer.effect(
    Memory,
    Effect.gen(function* () {
      const db = yield* Db;
      /** The rows live as of a version that has a `memory.versions` row; an unknown id joins nothing. */
      const stored = (a: { readonly memoryVersionId: MemoryVersionId; readonly kind?: Kind }) =>
        Effect.gen(function* () {
          const rows = yield* db
            .select({
              precedentId: memoryPrecedents.id,
              kind: memoryPrecedents.kind,
              content: memoryPrecedents.content,
            })
            .from(memoryPrecedents)
            .innerJoin(added, eq(added.id, memoryPrecedents.versionId))
            .innerJoin(pinned, eq(pinned.id, a.memoryVersionId))
            .leftJoin(retired, eq(retired.id, memoryPrecedents.retiredVersionId))
            .where(
              and(
                lte(added.number, pinned.number),
                or(isNull(memoryPrecedents.retiredVersionId), gt(retired.number, pinned.number)),
                a.kind === undefined ? undefined : eq(memoryPrecedents.kind, a.kind),
              ),
            )
            .orderBy(asc(added.number), asc(memoryPrecedents.id));
          return yield* Effect.forEach(rows, (row) => {
            // A merged row's content also holds its statements: only the two keys of a precedent are read.
            const content = row.content as { readonly policyRef?: unknown; readonly ruling?: unknown };
            return decodeRow({
              precedentId: row.precedentId,
              kind: row.kind,
              precedent: { policyRef: content.policyRef, ruling: content.ruling },
            });
          });
        });

      /** The candidate a passed `CitationChecked` names, as an overlay of its base version; none when none names it. */
      const candidate = (a: { readonly memoryVersionId: MemoryVersionId; readonly kind?: Kind }) =>
        Effect.gen(function* () {
          const [named] = yield* db
            .select({ distillationId: sql<string>`${events.payload}->>'distillationId'` })
            .from(events)
            .where(
              and(
                eq(events.type, "CitationChecked"),
                sql`${events.payload}->>'candidateMemoryVersionId' = ${a.memoryVersionId}`,
                sql`(${events.payload}->>'passed')::boolean`,
              ),
            )
            .limit(1);
          if (named === undefined) return Option.none<ReadonlyArray<StoredPrecedent>>();
          const facts = yield* distillationFactsOn(db, named.distillationId);
          const started = facts.started?.event;
          const runId = facts.cited?.runId;
          if (started === undefined || runId === undefined) return Option.none<ReadonlyArray<StoredPrecedent>>();
          const run = yield* distillerRunOn(db, runId);
          const entry = Option.flatMap(run, (r) =>
            r.proposal === undefined ? Option.none() : mergedEntryOf(r.proposal),
          );
          if (Option.isNone(run) || Option.isNone(entry)) return Option.none<ReadonlyArray<StoredPrecedent>>();
          const base = yield* stored({
            memoryVersionId: started.memoryVersionId,
            ...(a.kind === undefined ? {} : { kind: a.kind }),
          });
          if (a.kind !== undefined && a.kind !== started.kind) return Option.some(base);
          const originals = new Set<string>(run.value.precedentIds);
          // The originals in the order the run was handed them, as the commit builds the merged precedent.
          const ofKind = new Map<string, StoredPrecedent>(
            (yield* stored({ memoryVersionId: started.memoryVersionId, kind: started.kind })).map((p) => [
              p.precedentId,
              p,
            ]),
          );
          const handed = run.value.precedentIds.flatMap((id) => {
            const found = ofKind.get(id);
            return found === undefined ? [] : [found];
          });
          const content = mergedPrecedentOf(entry.value.statements, handed);
          const merged = yield* decodeRow({
            precedentId: started.distillationId,
            kind: started.kind,
            precedent: { policyRef: content.policyRef, ruling: content.ruling },
          });
          return Option.some([...base.filter((p) => !originals.has(p.precedentId)), merged]);
        });

      const precedents = (a: { readonly memoryVersionId: MemoryVersionId; readonly kind?: Kind }) =>
        Effect.gen(function* () {
          const [known] = yield* db
            .select({ id: memoryVersions.id })
            .from(memoryVersions)
            .where(eq(memoryVersions.id, a.memoryVersionId));
          if (known !== undefined) return yield* stored(a);
          return Option.getOrElse(yield* candidate(a), (): ReadonlyArray<StoredPrecedent> => []);
        }).pipe(Effect.orDie);
      return Memory.of({ precedents });
    }),
  );
}
