/**
 * `replay@1` against the stub pack (story 49): parity with the walk. The same job, decided by the walk at the student
 * level and replayed under the same bundle version, shows the same decision `RunStarted.input` and the same example
 * turns in the decision prompt. A capturing provider records every prompt; its scoring answers pick the first
 * category, `plain`, so the kind is `plain/r1`, earned here, and the walk's student decides. The stub pack fires no
 * seen trigger, so the replay's student decides too.
 *
 * And a scoring call that fails: the replay would pass up and still ends with its `ReplayEnded`.
 */
import { expect, layer } from "@effect/vitest";
import { type ImageId, JobId, PolicyVersionId, PromotionId } from "@kernel/domain/ids";
import { Kind } from "@kernel/domain/vocabulary";
import type { BundleVersion } from "@kernel/kernel/settings/Settings";
import { replayOf } from "@kernel/kernel/workflows/replay/replay";
import { walkOf } from "@kernel/kernel/workflows/walk";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { stubBundleVersion, stubModels, stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { Effect } from "effect";
import type { Prompt } from "effect/ai";
import { capturingProvider, providerFailure, readingAnswer } from "../../gateway/doubles.js";
import { eventOf, pngBytes, receive, storedOfJob, uuid7, walkEnd } from "../support.js";
import { engineWith, eventIn, multiVersionSettings, replayServicesFor, runReplay } from "./support.js";

type Stub = typeof stubPack;

const walk = walkOf(stubPack);
const replay = replayOf(stubPack);

const RULING = { outcome: "yes", ruleId: "r1", reason: "Rule r1 covers books.", confidence: 0.9 } as const;

/** The live version, with one stored pair: the student's decision runs get it as example turns. */
const VERSION: BundleVersion<Stub> = {
  ...stubBundleVersion,
  pairs: [
    {
      jobId: JobId.make(uuid7()),
      input: {
        jobId: JobId.make(uuid7()),
        topic: "books",
        size: 2,
        policyVersionId: PolicyVersionId.make(stubPolicyVersion.policyVersionId),
        precedentIds: [],
        budgetLimit: 50_000,
      },
      proposal: { outcome: "no", ruleId: "r1", reason: "Rule r1 does not cover it.", confidence: 0.8 },
    },
  ],
};

const textOf = (message: Prompt.Message): string =>
  typeof message.content === "string"
    ? message.content
    : (message.content as ReadonlyArray<{ readonly type: string; readonly text?: string }>)
        .filter((part) => part.type === "text")
        .map((part) => part.text ?? "")
        .join("");

layer(freshDatabaseLayer("replay_stub"), { timeout: 120_000 })("replay@1 on the stub pack", (it) => {
  it.effect("parity: the walk's student and the replay hand the decider the same input and example turns", () => {
    const double = capturingProvider({
      generateText: (options, limits) =>
        options.responseFormat.type === "json" && options.responseFormat.objectName === "StubRuling"
          ? Effect.succeed([
              { type: "text", text: JSON.stringify(RULING) },
              { type: "finish", reason: "stop", usage: { inputTokens: { total: 50 }, outputTokens: { total: 9 } } },
            ])
          : readingAnswer(options, limits),
    });
    const env = engineWith(
      walk,
      replay,
      replayServicesFor({
        pack: stubPack,
        settings: multiVersionSettings({
          live: VERSION,
          bundles: [],
          current: stubPolicyVersion,
          policies: [],
          models: stubModels,
        }),
        slot: double.slot,
        earned: [Kind.make("plain/r1")],
      }),
    );
    const jobId = JobId.make(uuid7());
    return Effect.gen(function* () {
      yield* receive({
        jobId,
        bytes: pngBytes(`parity:${uuid7()}`),
        item: (imageId: ImageId) => ({ title: "A book", imageId }),
        policyVersionId: stubPolicyVersion.policyVersionId,
      });
      const walked = yield* walkEnd(walk, jobId);
      expect(walked.end).toBe("decided");
      const { executionId, result } = yield* runReplay(replay, {
        promotionId: PromotionId.make(uuid7()),
        jobId,
        bundleVersionId: VERSION.bundleVersionId,
      });
      expect(result).toBe("yes");

      const stored = yield* storedOfJob(jobId);
      expect(eventOf(stored, "LevelChosen")).toMatchObject({ level: "student" });
      const walkDecision = eventIn(stored, walked.executionId, "RunStarted", "decide/student");
      const replayDecision = eventIn(stored, executionId, "RunStarted", "decide/student");
      expect(walkDecision?.purpose).toBe("live");
      expect(replayDecision?.purpose).toBe("replay");
      expect(replayDecision?.input).toEqual(walkDecision?.input);

      const prompts = double.captured.language
        .filter((o) => o.responseFormat.type === "json" && o.responseFormat.objectName === "StubRuling")
        .map((o) => o.prompt.content.map((m: Prompt.Message) => ({ role: m.role, text: textOf(m) })));
      expect(prompts).toHaveLength(2);
      const pair = VERSION.pairs?.[0];
      // The example turns are the stored pair's, in both prompts.
      expect(prompts[0]?.slice(1, 3)).toEqual([
        { role: "user", text: JSON.stringify(pair?.input) },
        { role: "assistant", text: JSON.stringify(pair?.proposal) },
      ]);
      expect(prompts[1]).toEqual(prompts[0]);
    }).pipe(Effect.provide(env));
  });

  it.effect("a scoring call that fails would pass up, with one ReplayEnded", () => {
    const double = capturingProvider({ decide: () => Effect.fail(providerFailure("scoring down")) });
    const env = engineWith(
      walk,
      replay,
      replayServicesFor({
        pack: stubPack,
        settings: multiVersionSettings({
          live: VERSION,
          bundles: [],
          current: stubPolicyVersion,
          policies: [],
          models: stubModels,
        }),
        slot: double.slot,
      }),
    );
    const jobId = JobId.make(uuid7());
    return Effect.gen(function* () {
      yield* receive({
        jobId,
        bytes: pngBytes(`scoring:${uuid7()}`),
        item: (imageId: ImageId) => ({ title: "A book", imageId }),
        policyVersionId: stubPolicyVersion.policyVersionId,
      });
      const { executionId, result } = yield* runReplay(replay, {
        promotionId: PromotionId.make(uuid7()),
        jobId,
        bundleVersionId: VERSION.bundleVersionId,
      });
      expect(result).toBe("would-pass-up");
      const own = (yield* storedOfJob(jobId)).filter((s) => s.executionId === executionId);
      expect(own.some((s) => s.stepName === "field-check/student" && s.type === "ModelCallFailed")).toBe(true);
      expect(own.some((s) => s.stepName === "kind" || s.stepName === "decide/student")).toBe(false);
      expect(own.filter((s) => s.type === "ReplayEnded")).toHaveLength(1);
    }).pipe(Effect.provide(env));
  });
});
