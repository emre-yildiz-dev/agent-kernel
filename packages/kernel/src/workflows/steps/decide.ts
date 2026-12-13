/**
 * Walk step 6, `decide/<level>` (story 17, REQ-108, REQ-109, REQ-114), and the shadow run `shadow/decide` (REQ-113):
 * one run under the pack's decision identity. Its input is the pack's `decisionInput`: the verified fields, the job's
 * policy version, the precedents of the memory version the serving bundle pins (AD-12, INV-12), and the budget limit.
 * The bundle version (the one `LevelChosen` recorded; for the student the context's first) and the budget limit are
 * recorded in `RunStarted`.
 *
 * Examples (story 48, REQ-508): a student-level run is handed the pairs its bundle version stored at publication, as
 * stored, also when it resumes; never anything read from the record. A teacher-level run gets none (REQ-065).
 *
 * The shadow run is the same body at the student level, with purpose `shadow` and step `shadow/decide`. Its output is
 * recorded and never used; a gateway refusal of it is the `Refused` tag, so it never fails the walk.
 */
import { RunId } from "@kernel/domain/ids";
import type { DomainPack } from "@kernel/domain/pack";
import type { Level, Purpose } from "@kernel/domain/vocabulary";
import { Effect, Schema } from "effect";
import { Gateway } from "../../gateway/Gateway.js";
import { Memory } from "../../memory/Memory.js";
import { Settings } from "../../settings/Settings.js";
import {
  budgetLimitOf,
  findEvent,
  jobReceived,
  ownEvents,
  proposedFields,
  RunNotRecorded,
  type WalkContext,
} from "./context.js";
import { RunEndingTag } from "./extract.js";
import { kindStep } from "./kind.js";
import { levelStep } from "./level.js";

export const decideStep = (level: Level) => `decide/${level}` as const;

export const shadowStep = "shadow/decide";

/** The step's result: the run's id and how it ended. */
export const DecideResult = Schema.Struct({ runId: RunId, ending: RunEndingTag });
export type DecideResult = typeof DecideResult.Type;

/** The shadow step's result: the run's id and how it ended, or `Refused` when the gateway refused the run. */
export const ShadowResult = Schema.Union([DecideResult, Schema.TaggedStruct("Refused", {})]);
export type ShadowResult = typeof ShadowResult.Type;

/** One decision run at `level` for `purpose`, appended under `step`. */
const decisionRun = (
  pack: DomainPack,
  ctx: WalkContext,
  a: { readonly level: Level; readonly fieldsLevel: Level; readonly purpose: Purpose; readonly step: string },
) =>
  Effect.gen(function* () {
    const own = yield* ownEvents(ctx, a.step);
    const ended = findEvent(own, "RunEnded");
    if (ended !== undefined) return { runId: ended.runId, ending: ended.ending._tag } satisfies DecideResult;
    const chosen = findEvent(yield* ownEvents(ctx, levelStep), "LevelChosen");
    if (chosen === undefined) return yield* new RunNotRecorded();
    // A run that started and never ended is resumed with what its `RunStarted` recorded: bundle version and input.
    const started = findEvent(own, "RunStarted");
    const bundleVersionId =
      started?.bundleVersionId ?? (a.level === "student" ? ctx.bundleVersionId : undefined) ?? chosen.bundleVersionId;
    let input: unknown = started?.input;
    const settings = yield* Settings;
    const bundle = yield* settings.bundleVersion(bundleVersionId);
    if (started === undefined) {
      const received = yield* jobReceived(ctx);
      const policy = yield* settings.policyVersion(received.event.policyVersionId);
      const derived = findEvent(yield* ownEvents(ctx, kindStep), "KindDerived");
      const precedents = yield* (yield* Memory).precedents({
        // The context's memory version serves student-level runs only; a teacher run reads its bundle's pin (INV-12).
        memoryVersionId: (a.level === "student" ? ctx.memoryVersionId : undefined) ?? bundle.bundle.memoryVersionId,
        ...(derived?.kind === undefined ? {} : { kind: derived.kind }),
      });
      input = pack.decisionInput({
        jobId: ctx.jobId,
        fields: yield* proposedFields(ctx, a.fieldsLevel),
        policyVersionId: policy.policyVersionId,
        policy: policy.policy,
        precedents: precedents.map((p) => ({ precedentId: p.precedentId, precedent: p.precedent })),
        budgetLimit: yield* budgetLimitOf(pack.schemas.decision.name),
      });
    }
    const examples =
      a.level === "student" ? (bundle.pairs ?? []).map((pair) => ({ input: pair.input, proposal: pair.proposal })) : [];
    const gateway = yield* Gateway;
    const result = yield* gateway.run({
      identity: "decision",
      input,
      ...(examples.length === 0 ? {} : { examples }),
      level: a.level,
      purpose: a.purpose,
      subject: { _tag: "Job", jobId: ctx.jobId },
      step: a.step,
      bundleVersionId,
      key: { executionId: ctx.executionId, stepName: a.step },
    });
    return { runId: result.runId, ending: result.ending._tag } satisfies DecideResult;
  });

/** `decide/<level>`: the job's decision run. `fieldsLevel` is the level of the extraction whose fields passed. */
export const decide = (pack: DomainPack, ctx: WalkContext, level: Level, fieldsLevel: Level) =>
  decisionRun(pack, ctx, { level, fieldsLevel, purpose: ctx.purpose, step: decideStep(level) });

/** `shadow/decide`: the student decides after the exit; recorded, never used. A gateway refusal is `Refused`. */
export const shadow = (pack: DomainPack, ctx: WalkContext, fieldsLevel: Level) =>
  decisionRun(pack, ctx, { level: "student", fieldsLevel, purpose: "shadow", step: shadowStep }).pipe(
    Effect.map((result): ShadowResult => result),
    Effect.catchTag(
      [
        "BudgetLimitMissing",
        "ScriptedInLive",
        "ProviderUnavailable",
        "InstructionsMissing",
        "ImageMissing",
        "BundleVersionNotFound",
      ],
      () => Effect.succeed<ShadowResult>({ _tag: "Refused" }),
    ),
  );
