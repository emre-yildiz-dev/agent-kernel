/**
 * A ruling in a student's answer is never proposed (story 108, REQ-663). The scripted provider adds a ruling to every
 * decision whose prompt holds no example turn, so an example-less student version may answer with one. Only
 * `propose-precedent` proposes, it reads `decide/teacher` only, and `replay@1` has no such step.
 *
 * Built from the stub pack, on `WorkflowTestLive` against a fresh database, with a provider double whose every decision
 * carries a ruling: an earned kind's student walk and one replay record no `PrecedentProposed`; a kind not earned is
 * decided by the teacher and shadowed by the student, and only the teacher's run is proposed.
 */
import { expect, layer } from "@effect/vitest";
import { type ImageId, JobId, PromotionId } from "@kernel/domain/ids";
import { Kind } from "@kernel/domain/vocabulary";
import { replayOf } from "@kernel/kernel/workflows/replay/replay";
import { walkOf } from "@kernel/kernel/workflows/walk";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { stubBundleVersion, stubModels, stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { Effect } from "effect";
import { capturingProvider, readingAnswer } from "../gateway/doubles.js";
import { engineWith, eventIn, multiVersionSettings, replayServicesFor, runReplay } from "./replay/support.js";
import { eventOf, pngBytes, receive, storedOfJob, uuid7, walkEnd } from "./support.js";

const walk = walkOf(stubPack);
const replay = replayOf(stubPack);

const PRECEDENT = { policyRef: "r1", ruling: "Second-hand books count." } as const;
const RULING = { outcome: "yes", ruleId: "r1", reason: "Rule r1 covers books.", confidence: 0.9 } as const;

/** Every decision answers with the ruling, at either level; the other calls read their answer. */
const rulingEverywhere = () =>
  capturingProvider({
    generateText: (options, limits) =>
      options.responseFormat.type === "json" && options.responseFormat.objectName === "StubRuling"
        ? Effect.succeed([
            { type: "text", text: JSON.stringify({ ...RULING, precedent: PRECEDENT }) },
            { type: "finish", reason: "stop", usage: { inputTokens: { total: 50 }, outputTokens: { total: 9 } } },
          ])
        : readingAnswer(options, limits),
  });

/** The services with the example-less stub version live and `earned` earned. */
const envWith = (earned: ReadonlyArray<Kind>) =>
  engineWith(
    walk,
    replay,
    replayServicesFor({
      pack: stubPack,
      settings: multiVersionSettings({
        live: stubBundleVersion,
        bundles: [],
        current: stubPolicyVersion,
        policies: [],
        models: stubModels,
      }),
      slot: rulingEverywhere().slot,
      earned,
    }),
  );

const receiveJob = (label: string) =>
  Effect.gen(function* () {
    const jobId = JobId.make(uuid7());
    yield* receive({
      jobId,
      bytes: pngBytes(`${label}:${uuid7()}`),
      item: (imageId: ImageId) => ({ title: "A book", imageId }),
      policyVersionId: stubPolicyVersion.policyVersionId,
    });
    return jobId;
  });

type Ended = { readonly ending?: { readonly proposal?: { readonly precedent?: unknown } } } | undefined;

/** The ruling a run's `RunEnded` recorded in its proposal. */
const rulingOf = (event: unknown) => (event as Ended)?.ending?.proposal?.precedent;

const proposedOf = (stored: ReadonlyArray<{ readonly type: string }>) =>
  stored.filter((s) => s.type === "PrecedentProposed");

layer(freshDatabaseLayer("walk_student_ruling"), { timeout: 120_000 })("a student's ruling (REQ-663)", (it) => {
  it.effect("an earned kind's student walk and one replay, each answering with a ruling, propose nothing", () =>
    Effect.gen(function* () {
      const jobId = yield* receiveJob("student-ruling");
      const walked = yield* walkEnd(walk, jobId);
      expect(walked.end).toBe("decided");
      const { executionId, result } = yield* runReplay(replay, {
        promotionId: PromotionId.make(uuid7()),
        jobId,
        bundleVersionId: stubBundleVersion.bundleVersionId,
      });
      expect(result).toBe("yes");

      const stored = yield* storedOfJob(jobId);
      expect(eventOf(stored, "LevelChosen")).toMatchObject({ level: "student" });
      // The ruling was in both student proposals, and neither was proposed.
      expect(rulingOf(eventIn(stored, walked.executionId, "RunEnded", "decide/student"))).toEqual(PRECEDENT);
      expect(rulingOf(eventIn(stored, executionId, "RunEnded", "decide/student"))).toEqual(PRECEDENT);
      expect(eventOf(stored, "RunEnded", "decide/teacher")).toBeUndefined();
      expect(stored.some((s) => s.stepName === "propose-precedent")).toBe(false);
      expect(proposedOf(stored)).toEqual([]);
    }).pipe(Effect.provide(envWith([Kind.make("plain/r1")]))),
  );

  it.effect("a kind not earned: the teacher's ruling is proposed once; the student's shadow ruling is not", () =>
    Effect.gen(function* () {
      const jobId = yield* receiveJob("shadow-ruling");
      const walked = yield* walkEnd(walk, jobId);
      expect(walked.end).toBe("decided");
      const stored = yield* storedOfJob(jobId);
      const teacher = eventOf(stored, "RunEnded", "decide/teacher");
      expect(rulingOf(eventOf(stored, "RunEnded", "shadow/decide"))).toEqual(PRECEDENT);
      expect(proposedOf(stored)).toHaveLength(1);
      expect(eventOf(stored, "PrecedentProposed")?.runId).toBe(teacher?.runId);
      expect(eventOf(stored, "PrecedentProposed")?.precedent).toEqual(PRECEDENT);
    }).pipe(Effect.provide(envWith([]))),
  );
});
