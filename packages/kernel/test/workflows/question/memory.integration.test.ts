/**
 * The `memory` line of the question catalogue through `question@1` (story 61): REQ-327 and REQ-363, INV-24. Questions
 * go through the Inbox and run on the in-memory engine; the Outbox is the real one behind a wrapper that counts its
 * `export` calls. Precedents are proposed and approved through Memory's own functions; a merge is seeded as story 59's
 * commit will write it (as the memory export's own test does).
 *
 * The file shares one database, so each test reads only its own kinds and precedent ids.
 */
import { assert, expect, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { archivePrecedents } from "@kernel/db/schema/archive";
import { memoryMerges, memoryPrecedents, memoryReviews } from "@kernel/db/schema/memory";
import { jobs } from "@kernel/db/schema/projection";
import { AnswerRecorded } from "@kernel/domain/events/question";
import { JobId, type ProposalId, type QuestionId, RunId, UserId } from "@kernel/domain/ids";
import { Kind, WorkingDay } from "@kernel/domain/vocabulary";
import { propose, reviewPrecedent } from "@kernel/kernel/memory/proposals";
import { insertMemoryVersion } from "@kernel/kernel/memory/versions";
import { Outbox } from "@kernel/kernel/outbox/Outbox";
import { Record } from "@kernel/kernel/record/Record";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { inArray } from "drizzle-orm";
import { Effect, Schema } from "effect";
import type { LanguageModel } from "effect/ai";
import { capturingProvider } from "../../gateway/doubles.js";
import { principalOf } from "../../inbox/support.js";
import { uuid7 } from "../support.js";
import { analystAnswers, answerOf, ask, eventsOfQuestion, ofType, promptText, questionEnv } from "./support.js";

const freshKind = () => Kind.make(`special/${uuid7().slice(-8)}`);

/** A job of `kind` in the `jobs` projection, as Record folds a job's `KindDerived` into it. */
const jobOfKind = (kind: Kind) =>
  Effect.gen(function* () {
    const db = yield* Db;
    yield* db.insert(jobs).values({
      jobId: uuid7(),
      submitterId: uuid7(),
      imageId: "a".repeat(64),
      receivedDay: 3,
      status: "decided",
      kind,
      lastPosition: 0,
    });
  });

/** The row ids of an interpreting prompt: read from its last user message, the input's JSON. */
const rowIdsOf = (options: LanguageModel.ProviderOptions): Array<string> => {
  const last = [...options.prompt.content].reverse().find((m) => m.role === "user");
  const text = last?.role === "user" ? last.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("") : "";
  const input = JSON.parse(text) as { readonly rows: ReadonlyArray<{ readonly rowId: string }> };
  return input.rows.map((row) => row.rowId);
};

const decodeAnswered = Schema.decodeUnknownSync(Schema.toCodecJson(AnswerRecorded));

/** The question's one `AnswerRecorded`, decoded. */
const answerOfQuestion = (questionId: QuestionId) =>
  Effect.gen(function* () {
    const answered = ofType(yield* eventsOfQuestion(questionId), "AnswerRecorded");
    assert.strictEqual(answered.length, 1);
    return decodeAnswered(answered[0]);
  });

/** Proposes one precedent of `kind` and approves it as a finance user: its precedent id, version and review. */
const approved = (kind: Kind, ruling: string) =>
  Effect.gen(function* () {
    const proposalId: ProposalId = yield* propose({
      jobId: JobId.make(uuid7()),
      runId: RunId.make(uuid7()),
      kind,
      precedent: { policyRef: "r1", ruling },
      key: { executionId: uuid7(), stepName: "propose-precedent" },
    });
    const reviewed = yield* reviewPrecedent({
      review: { _tag: "Review", subject: { _tag: "Precedent", proposalId }, approve: true },
      by: { userId: UserId.make(uuid7()), role: "finance" },
    });
    if (reviewed.committed === undefined) return yield* Effect.die("the approval committed nothing");
    return { reviewId: reviewed.reviewId, ...reviewed.committed };
  });

layer(freshDatabaseLayer("question_memory_s61"), { timeout: 180_000 })("the memory line (story 61)", (it) => {
  it.effect(
    "REQ-327: the scripted analyst plans memory; rows are the export's precedents, fetched as the operator",
    () => {
      const env = questionEnv();
      return Effect.gen(function* () {
        const kind = freshKind();
        const first = yield* approved(kind, "Second-hand books count.");
        const second = yield* approved(kind, "A used textbook counts.");
        const operator = principalOf("operator");

        const { questionId, result } = yield* ask("What is in memory?", operator);
        assert.strictEqual(result, "answered");
        const answer = yield* answerOfQuestion(questionId);
        expect(answer.query).toEqual({ _tag: "memory", filters: {}, aggregate: { _tag: "Count" }, rowCap: 50 });
        for (const row of answer.rows) expect((row as { readonly _tag: string })._tag).toBe("memory");
        expect(answer.rowIds).toContain(first.precedentId);
        expect(answer.rowIds).toContain(second.precedentId);

        // Every fetch was the memory export (or the planning's catalogue reads), under the operator's own principal.
        expect(env.calls.map((call) => call.name)).toContain("memory");
        for (const call of env.calls) assert.deepStrictEqual(call.principal, operator);

        // The ids are the export's own precedents, as the operator reads them.
        const exported = yield* (yield* Outbox).export("memory", operator);
        const live = exported.precedents.map((p) => p.precedentId as string);
        for (const id of answer.rowIds) expect(live).toContain(id);
        expect(answer.figures).toEqual([
          { name: "precedents", value: { value: answer.rowIds.length, label: "counted" } },
        ]);
      }).pipe(Effect.provide(env.layer));
    },
  );

  it.effect("REQ-363: after one merge in kind K the rows of K are exactly its live precedent; no archived id", () => {
    const kind = freshKind();
    const planned = { _tag: "memory", filters: { kind }, aggregate: { _tag: "Count" }, rowCap: 50 } as const;
    const double = capturingProvider({
      generateText: analystAnswers({
        planning: answerOf(planned),
        interpreting: (options) => answerOf({ text: "These are in memory.", citedRowIds: rowIdsOf(options) })(),
      }),
    });
    const env = questionEnv({ slot: double.slot });
    return Effect.gen(function* () {
      const a = yield* approved(kind, "Original A.");
      const b = yield* approved(kind, "Original B.");
      // A job of kind K: the kernel refuses a planned kind no job holds (story 69 fix, architecture 1.6.39).
      yield* jobOfKind(kind);

      // The merge, as story 59's commit writes it: the replay's result, a version, the approving review, the merge,
      // the merged entry citing both originals, the originals retired and copied to the archive.
      const db = yield* Db;
      const mergeVersion = yield* insertMemoryVersion(db, { number: 10_000, workingDay: WorkingDay.make(3) });
      const mergeId = uuid7();
      const mergeReviewId = uuid7();
      yield* (yield* Record).append({
        event: {
          _tag: "DistillationReplayed",
          distillationId: mergeId,
          candidateMemoryVersionId: uuid7(),
          outcomeChanged: false,
          cases: 0,
          changedCases: 0,
        } as never,
      });
      yield* db.insert(memoryReviews).values({
        id: mergeReviewId,
        subject: "merge",
        subjectId: mergeId,
        producer: `run:${uuid7()}`,
        reviewer: "rule:replay-unchanged",
        approve: true,
      });
      yield* db.insert(memoryMerges).values({ id: mergeId, kind, versionId: mergeVersion, reviewId: mergeReviewId });
      yield* db.insert(memoryPrecedents).values({
        id: uuid7(),
        kind,
        content: {
          policyRef: "r1",
          ruling: "A and B.",
          statements: [{ text: "A and B.", sourceIds: [a.precedentId, b.precedentId] }],
        },
        versionId: mergeVersion,
        reviewId: mergeReviewId,
        reviewSubject: "merge",
        sourceId: mergeId,
      });
      yield* db
        .update(memoryPrecedents)
        .set({ retiredVersionId: mergeVersion })
        .where(inArray(memoryPrecedents.id, [a.precedentId, b.precedentId]));
      for (const [original, ruling] of [
        [a, "Original A."],
        [b, "Original B."],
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
      // One more precedent of K, approved after the merge: the one live un-merged entry.
      const live = yield* approved(kind, "Live C.");
      const archived: ReadonlyArray<string> = [a.precedentId, b.precedentId];

      const operator = principalOf("operator");
      const { questionId, result } = yield* ask("Which precedents of this kind are in memory?", operator);
      assert.strictEqual(result, "answered");
      const answer = yield* answerOfQuestion(questionId);
      expect(answer.rowIds).toEqual([live.precedentId]);
      expect(answer.figures).toEqual([{ name: "precedents", value: { value: 1, label: "counted" } }]);
      for (const call of env.calls) assert.deepStrictEqual(call.principal, operator);

      // The analyst's interpreting input and prompt hold no archived id.
      const [interpreting] = ofType(yield* eventsOfQuestion(questionId), "RunStarted", "answer");
      if (interpreting === undefined) return assert.fail("no interpreting run was started");
      expect((interpreting.input as { readonly rowIds: ReadonlyArray<string> }).rowIds).toEqual([live.precedentId]);
      const interpretingCall = double.captured.language.find(
        (o) => o.responseFormat.type === "json" && o.responseFormat.objectName === "Interpretation",
      );
      if (interpretingCall === undefined) return assert.fail("no interpreting call was captured");
      const prompt = promptText(interpretingCall);
      expect(prompt).toContain(live.precedentId);
      const shown = `${JSON.stringify(answer)} ${JSON.stringify(interpreting)} ${prompt}`;
      for (const id of archived) expect(shown).not.toContain(id);

      // Control: the originals are in the export's archive, so their absence above is the line's doing.
      const exported = yield* (yield* Outbox).export("memory", operator);
      const inArchive = exported.archive.filter((r) => r.kind === kind).map((r) => r.precedentId as string);
      expect([...inArchive].sort()).toEqual([...archived].sort());
    }).pipe(Effect.provide(env.layer));
  });
});
