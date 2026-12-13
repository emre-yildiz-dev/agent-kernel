/**
 * A full layer is distilled, checked and archived (story 59) on the scripted provider, end to end through the Inbox.
 * The file's database sets `precedentCapacity` to 21, so 21 precedents fill a kind and the scripted distiller merges
 * all 21 (REQ-558). `replay@1` is a stub that answers each case as scripted.
 *
 * - REQ-219, REQ-223, REQ-226, REQ-285, REQ-294, REQ-295, REQ-438, REQ-443, REQ-221, REQ-222b, REQ-558, INV-11, INV-12:
 *   no outcome changed; the rule reviews; the merge commits and is archived; a second merge retires the first.
 * - REQ-222, REQ-226 (finance): an outcome changed; the merge waits for finance's review; withheld from finance until
 *   its sources are released; an operator's review is refused by role; finance's approval commits.
 * - REQ-222: a disapproving review abandons as `review-refused`; the next approval is still refused.
 */
import { assert, expect, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { archivePrecedents } from "@kernel/db/schema/archive";
import { memoryMerges, memoryPrecedents, memoryReviews, memoryVersions } from "@kernel/db/schema/memory";
import { type DistillationId, MemoryVersionId, PrecedentId } from "@kernel/domain/ids";
import type { Kind } from "@kernel/domain/vocabulary";
import { Memory } from "@kernel/kernel/memory/Memory";
import { energyExport } from "@kernel/kernel/outbox/energy";
import { memoryExport } from "@kernel/kernel/outbox/memory";
import { distillation } from "@kernel/kernel/workflows/distillation/distillation";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { and, count, desc, eq, isNull } from "drizzle-orm";
import { Effect } from "effect";
import {
  accept,
  approval,
  DAY,
  distillationEnv,
  distillationsOf,
  drive,
  eventsOfDistillation,
  fill,
  freshKind,
  mergeReviewOf,
  principalOf,
  proposeOne,
  releaseSourcesToFinance,
  runEventsOf,
  seedCases,
  setCapacity,
  stubReplay,
  uuid7,
} from "./support.js";

const CAPACITY = 21;

const liveOf = (kind: Kind) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const [row] = yield* db
      .select({ n: count() })
      .from(memoryPrecedents)
      .where(and(eq(memoryPrecedents.kind, kind), isNull(memoryPrecedents.retiredVersionId)));
    return row?.n ?? 0;
  });

const newestVersion = Effect.gen(function* () {
  const db = yield* Db;
  const [row] = yield* db.select().from(memoryVersions).orderBy(desc(memoryVersions.number)).limit(1);
  if (row === undefined) return assert.fail("no memory version");
  return MemoryVersionId.make(row.id);
});

/** Fills `kind` to the capacity, then an approval of one more is refused and starts the kind's distillation. */
const refuseAtCapacity = (kind: Kind, already = 0) =>
  Effect.gen(function* () {
    const ids = yield* fill(kind, CAPACITY - already);
    const proposalId = yield* proposeOne(kind);
    expect(yield* accept(approval(proposalId), principalOf("finance"))).toBe("MemoryAtCapacity");
    const started = yield* distillationsOf(kind);
    const distillationId = started.at(-1);
    if (distillationId === undefined) return assert.fail("no distillation started");
    return { ids, proposalId, distillationId };
  });

const stub = stubReplay(({ jobId }) => (scripted.get(jobId) ?? "yes") as "yes" | "no");
/** Per job, what the stub replay answers; `yes` otherwise. */
const scripted = new Map<string, string>();

layer(freshDatabaseLayer("distillation_merge"), { timeout: 300_000 })("distillation@1 end to end", (it) => {
  it.effect("capacity 21 for the file's database", () => setCapacity(CAPACITY));

  it.effect(
    "REQ-294, REQ-219, REQ-558, REQ-221, REQ-222b, REQ-223, REQ-295, REQ-443: 21 precedents become one merged entry, reviewed by rule and archived",
    () =>
      Effect.gen(function* () {
        const kind = freshKind();
        const cases = yield* seedCases(kind, ["yes", "no", "yes"]);
        // Scripted before the refusal: the distillation starts at once.
        for (const jobId of cases) scripted.set(jobId, cases.indexOf(jobId) === 1 ? "no" : "yes");
        const { ids, proposalId, distillationId } = yield* refuseAtCapacity(kind);

        // REQ-294: exactly one DistillationStarted, naming the newest version as its base.
        const started = yield* eventsOfDistillation(distillationId, "DistillationStarted");
        expect(started).toHaveLength(1);
        expect(started[0]?.payload).toMatchObject({ kind, memoryVersionId: yield* newestVersion });

        expect(yield* drive(distillationId)).toBe("committed");

        // REQ-295: the same distillation started again is the same execution, with nothing appended twice.
        const first = yield* distillation.executionId({ distillationId });
        expect(yield* distillation.execute({ distillationId }, { discard: true })).toBe(first);
        expect(yield* drive(distillationId)).toBe("committed");
        expect(yield* eventsOfDistillation(distillationId, "DistillationStarted")).toHaveLength(1);

        // REQ-219, REQ-443: one distiller run at the teacher level, its input holding the budget limit and no spend.
        const runs = yield* runEventsOf(distillationId);
        expect(runs.started).toHaveLength(1);
        const run = runs.started[0] ?? {};
        expect(run).toMatchObject({
          identity: "distiller",
          level: "teacher",
          purpose: "replay",
          step: "distil",
          subject: { _tag: "Distillation", distillationId },
        });
        const input = run.input as { readonly [key: string]: unknown };
        expect(typeof input.budgetLimit).toBe("number");
        expect(Object.keys(input).filter((key) => /spen|cost|microUsd/i.test(key))).toEqual([]);
        expect(input.precedentIds).toEqual(ids);

        // REQ-558: ONE statement, the originals' texts joined in order, citing all 21 in order.
        const ended = runs.ended[0] as { readonly ending: { readonly _tag: string; readonly proposal?: unknown } };
        expect(ended.ending._tag).toBe("Proposed");
        const proposal = ended.ending.proposal as {
          readonly statements: ReadonlyArray<{ readonly text: string; readonly sourceIds: ReadonlyArray<string> }>;
        };
        expect(proposal.statements).toHaveLength(1);
        expect(proposal.statements[0]?.sourceIds).toEqual(ids);
        expect(proposal.statements[0]?.text).toBe(ids.map((_, i) => `r1: Ruling ${i + 1} of ${kind}.`).join(" "));

        // REQ-220: the check passed and named a candidate no `memory.versions` row holds (INV-12).
        const [cited] = yield* eventsOfDistillation(distillationId, "CitationChecked");
        if (cited === undefined) return assert.fail("no CitationChecked");
        const candidate = (cited.payload as { candidateMemoryVersionId: MemoryVersionId }).candidateMemoryVersionId;
        expect(cited?.payload).toMatchObject({ passed: true, runId: run.runId });
        const db = yield* Db;
        expect(yield* db.select().from(memoryVersions).where(eq(memoryVersions.id, candidate))).toEqual([]);

        // REQ-221: every replay read the candidate; the candidate holds the merged entry and none of the originals.
        expect(stub.starts.filter((s) => s.distillationId === distillationId).map((s) => s.memoryVersionId)).toEqual(
          cases.map(() => candidate),
        );
        const memory = yield* Memory;
        const overlay = yield* memory.precedents({ memoryVersionId: candidate, kind });
        expect(overlay.map((p) => p.precedentId)).toEqual([distillationId]);
        expect(overlay[0]?.precedent.policyRef).toBe("r1");

        // REQ-222b: no outcome changed: replayed, reviewed by the rule, its producer the distiller run (INV-11).
        const [replayed] = yield* eventsOfDistillation(distillationId, "DistillationReplayed");
        expect(replayed?.payload).toMatchObject({ outcomeChanged: false, cases: 3, changedCases: 0 });
        const [review] = yield* db
          .select()
          .from(memoryReviews)
          .where(and(eq(memoryReviews.subject, "merge"), eq(memoryReviews.subjectId, distillationId)));
        expect(review).toMatchObject({
          reviewer: "rule:replay-unchanged",
          producer: `run:${run.runId}`,
          approve: true,
        });

        // REQ-223: the commit.
        const [committed] = yield* eventsOfDistillation(distillationId, "MergeCommitted");
        if (committed === undefined) return assert.fail("no MergeCommitted");
        const mergeVersion = (committed.payload as { memoryVersionId: MemoryVersionId }).memoryVersionId;
        expect(committed?.payload).toMatchObject({ reviewId: review?.id, archivedPrecedentIds: ids });
        expect(mergeVersion).toBe(yield* newestVersion);
        const [merge] = yield* db.select().from(memoryMerges).where(eq(memoryMerges.id, distillationId));
        expect(merge).toMatchObject({ kind, versionId: mergeVersion, reviewId: review?.id });
        const [merged] = yield* db.select().from(memoryPrecedents).where(eq(memoryPrecedents.id, distillationId));
        expect(merged).toMatchObject({ sourceId: distillationId, reviewSubject: "merge", retiredVersionId: null });
        const originals = yield* db.select().from(memoryPrecedents).where(eq(memoryPrecedents.kind, kind));
        for (const row of originals.filter((r) => r.id !== distillationId)) {
          expect(row.retiredVersionId).toBe(mergeVersion);
        }
        const archived = yield* db
          .select()
          .from(archivePrecedents)
          .where(eq(archivePrecedents.mergeId, distillationId));
        expect(archived.map((row) => row.id).sort()).toEqual([...ids].sort());
        expect(yield* liveOf(kind)).toBe(1);

        // REQ-438: read as of the base, the originals; as of the merge's version, the merged entry.
        const base = started[0];
        if (base === undefined) return assert.fail("no DistillationStarted");
        const before = yield* memory.precedents({
          memoryVersionId: (base.payload as { memoryVersionId: MemoryVersionId }).memoryVersionId,
          kind,
        });
        expect(before.map((p) => p.precedentId)).toEqual(ids);
        const after = yield* memory.precedents({ memoryVersionId: mergeVersion, kind });
        expect(after.map((p) => p.precedentId)).toEqual([distillationId]);

        // REQ-226: the export lists the merge with its review and replay, and the trace resolves into the archive.
        const exported = yield* memoryExport(principalOf("operator"));
        const listed = exported.merges.find((m) => m.distillationId === distillationId);
        expect(listed).toMatchObject({
          kind,
          memoryVersionId: mergeVersion,
          review: { reviewId: review?.id, reviewer: { _tag: "Rule", rule: "replay-unchanged" } },
          replay: { cases: { value: 3, label: "counted" }, changedCases: { value: 0, label: "counted" } },
        });
        expect(listed && "retiredMemoryVersionId" in listed).toBe(false);
        const archive = new Map(exported.archive.map((row) => [row.precedentId, row]));
        for (const id of listed?.entry.statements.flatMap((s) => s.sourceIds) ?? []) {
          expect(archive.get(id)?.mergeId).toBe(distillationId);
        }
        expect(exported.capacity.find((c) => c.kind === kind)?.used.value).toBe(1);
        expect(exported.versions.some((v) => v.memoryVersionId === mergeVersion)).toBe(true);

        // REQ-285: the distiller's calls are a distillation row of the kind, metered; in no job's energy.
        const energy = yield* energyExport(principalOf("operator"), { fromDay: DAY, toDay: DAY });
        const row = energy.distillation.find((d) => d.kind === kind);
        expect(row?.energy.microUsd).toBeGreaterThan(0);
        expect(energy.unallocatedReplay).toEqual([]);
        expect(energy.perDecision.filter((d) => d.purpose === "replay")).toEqual([]);

        // The layer is free again: the approval refused at capacity now commits.
        expect(yield* accept(approval(proposalId), principalOf("finance"))).toBe("accepted");
        expect(yield* liveOf(kind)).toBe(2);

        // REQ-226: a second merge retires the first merged entry, which then carries its retiring version.
        const second = yield* refuseAtCapacity(kind, 2);
        expect(second.distillationId).not.toBe(distillationId);
        expect(yield* drive(second.distillationId)).toBe("committed");
        const again = yield* memoryExport(principalOf("operator"));
        const retired = again.merges.find((m) => m.distillationId === distillationId);
        expect(retired?.retiredMemoryVersionId).toBe(yield* newestVersion);
        expect(again.merges.find((m) => m.distillationId === second.distillationId)).not.toHaveProperty(
          "retiredMemoryVersionId",
        );
        expect(again.archive.some((row) => row.precedentId === PrecedentId.make(distillationId))).toBe(true);
      }).pipe(Effect.provide(distillationEnv(stub))),
  );

  it.effect("INV-5: a second engine build reruns every step of a committed distillation and stores nothing twice", () =>
    Effect.gen(function* () {
      const kind = freshKind();
      const cases = yield* seedCases(kind, ["yes", "no"]);
      for (const jobId of cases) scripted.set(jobId, cases.indexOf(jobId) === 1 ? "no" : "yes");
      const distillationId = yield* Effect.gen(function* () {
        const { distillationId } = yield* refuseAtCapacity(kind);
        expect(yield* drive(distillationId)).toBe("committed");
        return distillationId;
      }).pipe(Effect.provide(distillationEnv(stub)));

      const snapshot = Effect.gen(function* () {
        const db = yield* Db;
        const ofType = (type: string) => Effect.map(eventsOfDistillation(distillationId, type), (e) => e.length);
        const [versions] = yield* db.select({ n: count() }).from(memoryVersions);
        const reviews = yield* db
          .select({ id: memoryReviews.id })
          .from(memoryReviews)
          .where(and(eq(memoryReviews.subject, "merge"), eq(memoryReviews.subjectId, distillationId)));
        const [cited] = yield* eventsOfDistillation(distillationId, "CitationChecked");
        return {
          runs: (yield* runEventsOf(distillationId)).started.length,
          started: yield* ofType("DistillationStarted"),
          cited: yield* ofType("CitationChecked"),
          candidate: (cited?.payload as { candidateMemoryVersionId?: string } | undefined)?.candidateMemoryVersionId,
          replayed: yield* ofType("DistillationReplayed"),
          committed: yield* ofType("MergeCommitted"),
          abandoned: yield* ofType("DistillationAbandoned"),
          reviews: reviews.map((r) => r.id),
          versions: versions?.n ?? 0,
          live: yield* liveOf(kind),
        };
      });
      const before = yield* snapshot;
      expect(before).toMatchObject({ runs: 1, started: 1, cited: 1, replayed: 1, committed: 1, abandoned: 0, live: 1 });
      expect(before.reviews).toHaveLength(1);

      // A crash and resume: the same distillation executed on a new engine build, whose steps hold no stored result.
      yield* Effect.gen(function* () {
        yield* distillation.execute({ distillationId }, { discard: true });
        expect(yield* drive(distillationId)).toBe("committed");
      }).pipe(Effect.provide(distillationEnv(stub)));
      expect(yield* snapshot).toEqual(before);
    }),
  );

  it.effect(
    "REQ-222, REQ-226: a changed outcome waits for finance's review, withheld from finance until its sources are released",
    () =>
      Effect.gen(function* () {
        const kind = freshKind();
        const cases = yield* seedCases(kind, ["yes", "yes"]);
        scripted.set(cases[0] as string, "no");
        const { distillationId } = yield* refuseAtCapacity(kind);
        expect(yield* drive(distillationId)).toBe("awaiting");
        const execution = yield* distillation.poll(yield* distillation.executionId({ distillationId }));
        expect(execution._tag === "Some" && execution.value._tag).toBe("Suspended");
        const [replayed] = yield* eventsOfDistillation(distillationId, "DistillationReplayed");
        expect(replayed?.payload).toMatchObject({ outcomeChanged: true, cases: 2, changedCases: 1 });

        // The operator sees the pending merge; finance not, while a source job's decision has not been drawn.
        const pendingOf = (role: "operator" | "finance") =>
          Effect.map(memoryExport(principalOf(role)), (exported) =>
            exported.pendingMerges.filter((p) => p.distillationId === distillationId),
          );
        const pending = yield* pendingOf("operator");
        expect(pending).toHaveLength(1);
        expect(pending[0]?.kind).toBe(kind);
        expect(pending[0]?.entry.statements[0]?.sourceIds).toHaveLength(CAPACITY);
        expect(yield* pendingOf("finance")).toEqual([]);
        yield* releaseSourcesToFinance(kind);
        expect(yield* pendingOf("finance")).toHaveLength(1);

        // A merge review by an operator or an employee is refused by the role table.
        expect(yield* accept(mergeReviewOf(distillationId), principalOf("operator"))).toBe("RoleRefused");
        expect(yield* accept(mergeReviewOf(distillationId), principalOf("employee"))).toBe("RoleRefused");
        // Refusals: an unknown distillation; a second review.
        expect(yield* accept(mergeReviewOf(uuid7()), principalOf("finance"))).toBe("MergeNotFound");

        const reviewer = principalOf("finance");
        // Two reviews at once: one is stored, the other finds it under the memory lock.
        const answers = yield* Effect.all(
          [accept(mergeReviewOf(distillationId), reviewer), accept(mergeReviewOf(distillationId), reviewer)],
          { concurrency: 2 },
        );
        expect([...answers].sort()).toEqual(["MergeNotAwaitingReview", "accepted"]);
        const mergeReviews = yield* (yield* Db)
          .select({ id: memoryReviews.id })
          .from(memoryReviews)
          .where(and(eq(memoryReviews.subject, "merge"), eq(memoryReviews.subjectId, distillationId)));
        expect(mergeReviews).toHaveLength(1);
        expect(yield* drive(distillationId)).toBe("committed");

        const exported = yield* memoryExport(principalOf("operator"));
        expect(exported.pendingMerges.filter((p) => p.distillationId === distillationId)).toEqual([]);
        expect(exported.merges.find((m) => m.distillationId === distillationId)).toMatchObject({
          review: { reviewer: { _tag: "User", userId: reviewer.userId } },
          replay: { cases: { value: 2 }, changedCases: { value: 1 } },
        });
        // A committed merge awaits no review.
        expect(yield* accept(mergeReviewOf(distillationId), principalOf("finance"))).toBe("MergeNotAwaitingReview");
      }).pipe(Effect.provide(distillationEnv(stub))),
  );

  it.effect("REQ-222: finance's disapproval abandons as review-refused; the next approval is still refused", () =>
    Effect.gen(function* () {
      const kind = freshKind();
      const cases = yield* seedCases(kind, ["no"]);
      scripted.set(cases[0] as string, "yes");
      const { distillationId, proposalId } = yield* refuseAtCapacity(kind);
      expect(yield* drive(distillationId)).toBe("awaiting");
      expect(yield* accept(mergeReviewOf(distillationId, false), principalOf("finance"))).toBe("accepted");
      expect(yield* drive(distillationId)).toBe("abandoned");
      const [abandoned] = yield* eventsOfDistillation(distillationId, "DistillationAbandoned");
      expect(abandoned?.payload).toMatchObject({ trigger: "review-refused" });
      const db = yield* Db;
      expect(yield* db.select().from(memoryMerges).where(eq(memoryMerges.id, distillationId))).toEqual([]);
      expect(yield* liveOf(kind)).toBe(CAPACITY);
      // REQ-224: still full; the refusal starts a new distillation, the abandoned one being closed.
      expect(yield* accept(approval(proposalId), principalOf("finance"))).toBe("MemoryAtCapacity");
      const all = yield* distillationsOf(kind);
      expect(all).toHaveLength(2);
      expect(all[1] as DistillationId).not.toBe(distillationId);
    }).pipe(Effect.provide(distillationEnv(stub))),
  );
});
