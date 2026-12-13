/**
 * The `memory` export through the Outbox (story 58): REQ-226, REQ-296, REQ-227, REQ-330, REQ-532 and REQ-218. The stub
 * pack, the day close's services (`closeEnv`) over one fresh database for the file. Each test uses kinds and working
 * days of its own and reads only its own rows. The export is read as it leaves: encoded with the export's JSON codec.
 */
import { expect, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { archivePrecedents } from "@kernel/db/schema/archive";
import { memoryMerges, memoryPrecedents, memoryReviews } from "@kernel/db/schema/memory";
import type { Principal } from "@kernel/domain/api/session";
import { JobId, type ProposalId, RunId, UserId } from "@kernel/domain/ids";
import { recordExportOf } from "@kernel/domain/messages/out/exports/index";
import { memoryExportOf } from "@kernel/domain/messages/out/exports/memory";
import { Kind, type Role, WorkingDay } from "@kernel/domain/vocabulary";
import { type PrecedentReview, propose, reviewPrecedent } from "@kernel/kernel/memory/proposals";
import { insertMemoryVersion } from "@kernel/kernel/memory/versions";
import { Outbox } from "@kernel/kernel/outbox/Outbox";
import { Record } from "@kernel/kernel/record/Record";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { stubPack } from "@kernel/test-utils/stubPack";
import { inArray } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { closeDay, closeEnv, decidedJob, judge, kindedJob, sampledWhole } from "../workflows/dayCloseSupport.js";

const uuid7 = (): string => Bun.randomUUIDv7();
const principalOf = (role: Role): Principal => ({ userId: UserId.make(uuid7()), role });
const freshKind = (prefix = "special") => Kind.make(`${prefix}/${uuid7().slice(-8)}`);

interface Exported {
  readonly _tag: string;
  readonly precedents: ReadonlyArray<{ readonly [key: string]: unknown }>;
  readonly capacity: ReadonlyArray<{ readonly kind: string; readonly [key: string]: unknown }>;
  readonly versions: ReadonlyArray<{ readonly memoryVersionId: string; readonly number: { readonly value: number } }>;
  readonly merges: ReadonlyArray<{ readonly distillationId: string; readonly [key: string]: unknown }>;
  readonly pendingMerges: ReadonlyArray<unknown>;
  readonly proposals: ReadonlyArray<{ readonly proposalId: string; readonly [key: string]: unknown }>;
  readonly archive: ReadonlyArray<{ readonly precedentId: string; readonly [key: string]: unknown }>;
  readonly handedInput?: unknown;
}

/** The export as it leaves for `principal`, encoded with its JSON codec and with the union of every export. */
const read = (principal: Principal, params?: unknown) =>
  Effect.gen(function* () {
    const outbox = yield* Outbox;
    const value = yield* outbox.export("memory", principal, params);
    const json = yield* Schema.encodeUnknownEffect(Schema.toCodecJson(memoryExportOf(stubPack)))(value);
    expect(yield* Schema.encodeUnknownEffect(Schema.toCodecJson(recordExportOf(stubPack)))(value)).toEqual(json);
    return json as unknown as Exported;
  });

const review = (proposalId: ProposalId, approve: boolean): PrecedentReview => ({
  _tag: "Review",
  subject: { _tag: "Precedent", proposalId },
  approve,
});

const proposeFor = (a: { readonly kind: Kind; readonly jobId?: JobId; readonly ruling?: string }) =>
  Effect.gen(function* () {
    const jobId = a.jobId ?? JobId.make(uuid7());
    const runId = RunId.make(uuid7());
    const proposalId = yield* propose({
      jobId,
      runId,
      kind: a.kind,
      precedent: { policyRef: "r1", ruling: a.ruling ?? `Ruling ${uuid7()}` },
      key: { executionId: uuid7(), stepName: "propose-precedent" },
    });
    return { jobId, runId, proposalId };
  });

const approve = (proposalId: ProposalId, by: Principal = principalOf("finance")) =>
  Effect.gen(function* () {
    const reviewed = yield* reviewPrecedent({ review: review(proposalId, true), by });
    if (reviewed.committed === undefined) return yield* Effect.die("the approval committed nothing");
    return { reviewId: reviewed.reviewId, ...reviewed.committed };
  });

const proposalIds = (exported: Exported) => exported.proposals.map((p) => p.proposalId);

layer(freshDatabaseLayer("memory_export"), { timeout: 180_000 })("the memory export (story 58)", (it) => {
  it.effect(
    "REQ-218: a teacher run's proposal approved by finance lists the run as producer, the principal as reviewer",
    () =>
      Effect.gen(function* () {
        const kind = freshKind();
        const reviewer = principalOf("finance");
        const { runId, proposalId } = yield* proposeFor({ kind, ruling: "Second-hand books count." });
        const committed = yield* approve(proposalId, reviewer);

        for (const role of ["operator", "finance"] as const) {
          const exported = yield* read(principalOf(role));
          expect(exported.precedents.filter((p) => p.kind === kind)).toEqual([
            {
              precedentId: committed.precedentId,
              kind,
              memoryVersionId: committed.memoryVersionId,
              precedent: { policyRef: "r1", ruling: "Second-hand books count." },
              review: {
                reviewId: committed.reviewId,
                producer: { _tag: "Run", runId },
                reviewer: { _tag: "User", userId: reviewer.userId },
              },
            },
          ]);
          expect(proposalIds(exported)).not.toContain(proposalId);
          expect(exported.capacity.filter((c) => c.kind === kind)).toEqual([
            { kind, used: { value: 1, label: "counted" }, limit: { value: 20, label: "counted" } },
          ]);
        }
      }).pipe(Effect.provide(closeEnv({ day: 1 }))),
  );

  it.effect("REQ-226: after one merge: capacity counts live entries, versions, the merge's sources, the archive", () =>
    Effect.gen(function* () {
      const kind = freshKind();
      const a = yield* proposeFor({ kind, ruling: "Original A." });
      const b = yield* proposeFor({ kind, ruling: "Original B." });
      const pa = yield* approve(a.proposalId);
      const pb = yield* approve(b.proposalId);

      // A seeded merge, as story 59's commit writes it: the replay's result, a version, the approving review, the
      // merge, the merged entry citing both originals, the originals retired and copied to the archive.
      const db = yield* Db;
      const { versions: before } = yield* read(principalOf("operator"));
      const number = Math.max(...before.map((v) => v.number.value)) + 1;
      const mergeVersion = yield* insertMemoryVersion(db, { number, workingDay: WorkingDay.make(1) });
      const mergeId = uuid7();
      const mergeReviewId = uuid7();
      const mergedId = uuid7();
      const runId = uuid7();
      yield* (yield* Record).append({
        event: {
          _tag: "DistillationReplayed",
          distillationId: mergeId,
          candidateMemoryVersionId: uuid7(),
          outcomeChanged: false,
          cases: 2,
          changedCases: 0,
        } as never,
      });
      yield* db.insert(memoryReviews).values({
        id: mergeReviewId,
        subject: "merge",
        subjectId: mergeId,
        producer: `run:${runId}`,
        reviewer: "rule:replay-unchanged",
        approve: true,
      });
      yield* db.insert(memoryMerges).values({ id: mergeId, kind, versionId: mergeVersion, reviewId: mergeReviewId });
      const entry = { statements: [{ text: "A and B.", sourceIds: [pa.precedentId, pb.precedentId] }] };
      yield* db.insert(memoryPrecedents).values({
        id: mergedId,
        kind,
        content: entry,
        versionId: mergeVersion,
        reviewId: mergeReviewId,
        reviewSubject: "merge",
        sourceId: mergeId,
      });
      yield* db
        .update(memoryPrecedents)
        .set({ retiredVersionId: mergeVersion })
        .where(inArray(memoryPrecedents.id, [pa.precedentId, pb.precedentId]));
      for (const [original, ruling] of [
        [pa, "Original A."],
        [pb, "Original B."],
      ] as const) {
        yield* db.insert(archivePrecedents).values({
          id: original.precedentId,
          kind,
          content: { policyRef: "r1", ruling },
          versionId: original.memoryVersionId,
          reviewId: original.reviewId,
          mergeId,
        });
      }
      const pending = yield* proposeFor({ kind });

      const exported = yield* read(principalOf("operator"));
      expect(exported.capacity.filter((c) => c.kind === kind)).toEqual([
        { kind, used: { value: 1, label: "counted" }, limit: { value: 20, label: "counted" } },
      ]);
      expect(exported.precedents.filter((p) => p.kind === kind)).toEqual([]);
      const listed = exported.versions.map((v) => v.memoryVersionId);
      for (const id of [pa.memoryVersionId, pb.memoryVersionId, mergeVersion]) expect(listed).toContain(id);
      const numbers = exported.versions.map((v) => v.number.value);
      expect(numbers).toEqual([...numbers].sort((x, y) => x - y));
      expect(exported.versions.find((v) => v.memoryVersionId === mergeVersion)?.number).toEqual({
        value: number,
        label: "counted",
      });
      expect(exported.merges.filter((m) => m.distillationId === mergeId)).toEqual([
        {
          distillationId: mergeId,
          kind,
          memoryVersionId: mergeVersion,
          entry,
          review: {
            reviewId: mergeReviewId,
            producer: { _tag: "Run", runId },
            reviewer: { _tag: "Rule", rule: "replay-unchanged" },
          },
          replay: { cases: { value: 2, label: "counted" }, changedCases: { value: 0, label: "counted" } },
        },
      ]);
      expect(exported.archive.filter((r) => r.kind === kind)).toEqual(
        [
          {
            precedentId: pa.precedentId,
            kind,
            precedent: { policyRef: "r1", ruling: "Original A." },
            mergeId,
            memoryVersionId: pa.memoryVersionId,
          },
          {
            precedentId: pb.precedentId,
            kind,
            precedent: { policyRef: "r1", ruling: "Original B." },
            mergeId,
            memoryVersionId: pb.memoryVersionId,
          },
        ].sort((x, y) => x.precedentId.localeCompare(y.precedentId)),
      );
      expect(proposalIds(exported)).toContain(pending.proposalId);
      expect(exported.pendingMerges).toEqual([]);
    }).pipe(Effect.provide(closeEnv({ day: 1 }))),
  );

  it.effect("REQ-296: of two proposals, one approved and one waiting, only the waiting one is listed", () =>
    Effect.gen(function* () {
      const kind = freshKind();
      const done = yield* proposeFor({ kind });
      yield* approve(done.proposalId);
      const waiting = yield* proposeFor({ kind, ruling: "Taxi tips count." });
      const exported = yield* read(principalOf("operator"));
      expect(exported.proposals.filter((p) => p.kind === kind)).toEqual([
        { proposalId: waiting.proposalId, kind, precedent: { policyRef: "r1", ruling: "Taxi tips count." } },
      ]);
    }).pipe(Effect.provide(closeEnv({ day: 1 }))),
  );

  it.effect("REQ-227, REQ-330: an operator reads a run's handed input; finance never gets the key", () =>
    Effect.gen(function* () {
      const record = yield* Record;
      const runId = RunId.make(uuid7());
      const jobId = JobId.make(uuid7());
      const input = {
        jobId,
        topic: "books",
        size: 3,
        policyVersionId: uuid7(),
        precedentIds: [],
        budgetLimit: 5000,
      };
      yield* record.append({
        event: {
          _tag: "RunStarted",
          runId,
          subject: { _tag: "Job", jobId },
          step: "decide/teacher",
          level: "teacher",
          purpose: "live",
          identity: "chooser",
          input,
        } as never,
        jobId,
      });

      const operator = yield* read(principalOf("operator"), { runId });
      expect(operator.handedInput).toEqual({ identity: "chooser", input });
      expect(Object.keys(operator).sort()).toEqual([
        "_tag",
        "archive",
        "capacity",
        "handedInput",
        "merges",
        "pendingMerges",
        "precedents",
        "proposals",
        "versions",
      ]);

      const finance = yield* read(principalOf("finance"), { runId });
      expect(Object.keys(finance)).not.toContain("handedInput");
      expect(JSON.stringify(finance)).not.toContain(runId);
      // An unknown run tells finance nothing either; the operator gets NotVisible.
      const financeUnknown = yield* read(principalOf("finance"), { runId: uuid7() });
      expect(Object.keys(financeUnknown)).not.toContain("handedInput");

      const outbox = yield* Outbox;
      const unknown = yield* Effect.flip(outbox.export("memory", principalOf("operator"), { runId: uuid7() }));
      expect(unknown._tag).toBe("NotVisible");
      const malformed = yield* Effect.flip(outbox.export("memory", principalOf("operator"), { runId: "nope" }));
      expect(malformed._tag).toBe("NotVisible");
      // No run named: no key.
      expect(Object.keys(yield* read(principalOf("operator")))).not.toContain("handedInput");
    }).pipe(Effect.provide(closeEnv({ day: 1 }))),
  );

  it.effect("REQ-532: finance waits for the draw that considered the source job and for its own verdict", () =>
    Effect.gen(function* () {
      const day = 10;
      const earned = freshKind("earned");
      const kind = freshKind();
      const finance = principalOf("finance");
      const operator = principalOf("operator");
      const values = sampledWhole();

      // J: a solo acceptance of an earned kind, sampled whole: it will be drawn. J2: teacher-decided, not drawn.
      // J0: a job with no DecisionIssued.
      const { j, j2, j0, pj, pj2, pj0 } = yield* Effect.gen(function* () {
        const j = (yield* decidedJob({ outcome: "no", level: "student", kind: earned })).jobId;
        const j2 = (yield* decidedJob({ outcome: "no", level: "teacher", kind })).jobId;
        const j0 = (yield* kindedJob({ label: "undecided", kind })).jobId;
        const pj = (yield* proposeFor({ kind, jobId: j })).proposalId;
        const pj2 = (yield* proposeFor({ kind, jobId: j2 })).proposalId;
        const pj0 = (yield* proposeFor({ kind, jobId: j0 })).proposalId;
        return { j, j2, j0, pj, pj2, pj0 };
      }).pipe(Effect.provide(closeEnv({ day, earned: [earned], values })));
      expect(j0).toBeDefined();

      const visible = (exported: Exported) =>
        proposalIds(exported).filter((id) => [pj, pj2, pj0].includes(id as never));

      // Undrawn: finance sees none; the operator sees all three.
      yield* Effect.gen(function* () {
        expect(visible(yield* read(finance))).toEqual([]);
        expect(new Set(visible(yield* read(operator)))).toEqual(new Set([pj, pj2, pj0]));
        // Finance's capacity rows never name the kind of a withheld proposal.
        expect((yield* read(finance)).capacity.map((c) => c.kind)).not.toContain(kind);
      }).pipe(Effect.provide(closeEnv({ day, earned: [earned], values })));

      yield* Effect.gen(function* () {
        yield* closeDay(day);
        // Drawn and unjudged: J withheld; J2 considered and not drawn: listed at once; J0 never decided: withheld.
        expect(visible(yield* read(finance))).toEqual([pj2]);
        expect((yield* read(finance)).capacity.map((c) => c.kind)).toContain(kind);
        expect(new Set(visible(yield* read(operator)))).toEqual(new Set([pj, pj2, pj0]));

        // Judged: listed.
        yield* judge(j);
        expect(new Set(visible(yield* read(finance)))).toEqual(new Set([pj, pj2]));
        expect(new Set(visible(yield* read(operator)))).toEqual(new Set([pj, pj2, pj0]));
      }).pipe(Effect.provide(closeEnv({ day: day + 1, earned: [earned], values })));
      expect(j2).toBeDefined();
    }),
  );
});
