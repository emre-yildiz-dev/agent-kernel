/**
 * Walk step 4, `field-check/<level>` (story 16, REQ-104, REQ-105, REQ-264, REQ-265, REQ-448): the scoring model's
 * probability for each value the pack scores (`pack.scoredValues`), against the image, then the pack's field check
 * against the threshold of the bundle version the run recorded. `FieldChecked` is decoded against its Schema before
 * it is appended.
 *
 * A run that did not propose is not checked: no `FieldChecked` is written and the step fails with the run's ending as
 * the trigger (REQ-265). A failure at the student level is handed to the teacher-level extraction (a pass-up); at the
 * teacher level it hands the job off, `HandedOff{trigger}` under this step's key. A scoring call that fails, or
 * answers out of range, hands the job off at either level (`ScoringFailed`, REQ-119).
 */
import { FieldChecked } from "@kernel/domain/events/walk";
import type { DomainPack } from "@kernel/domain/pack";
import type { Level } from "@kernel/domain/vocabulary";
import { Effect, Schema } from "effect";
import { Gateway } from "../../gateway/Gateway.js";
import { Settings } from "../../settings/Settings.js";
import { fieldCheckDefinition, imageOf } from "../scoring.js";
import {
  appendKeyed,
  FailureTrigger,
  findEvent,
  handOff,
  jobReceived,
  ownEvents,
  PackResultInvalid,
  RunNotRecorded,
  triggerOf,
  type WalkContext,
  WalkStepName,
} from "./context.js";
import { type ExtractResult, extractStep } from "./extract.js";

export const fieldCheckStep = (level: Level) => `field-check/${level}` as const;

/**
 * The step's result: passed; failed, with the trigger and the step that failed (at the student level only); or
 * handed off. Tags only (INV-5).
 */
export const FieldCheckResult = Schema.Union([
  Schema.TaggedStruct("Passed", {}),
  Schema.TaggedStruct("Failed", { trigger: FailureTrigger, failedStep: WalkStepName }),
  Schema.TaggedStruct("HandedOff", {}),
]);
export type FieldCheckResult = typeof FieldCheckResult.Type;

const passed: FieldCheckResult = { _tag: "Passed" };
const handedOff: FieldCheckResult = { _tag: "HandedOff" };

export const fieldCheck = (pack: DomainPack, ctx: WalkContext, level: Level, extracted: ExtractResult) =>
  Effect.gen(function* () {
    const step = fieldCheckStep(level);

    /** A failed check or a run without a proposal: a pass-up from the student, a hand-off from the teacher. */
    const fail = (trigger: FailureTrigger, failedStep: WalkStepName) =>
      Effect.gen(function* () {
        if (level === "student") return { _tag: "Failed", trigger, failedStep } satisfies FieldCheckResult;
        yield* handOff(ctx, step, triggerOf(trigger));
        return handedOff;
      });

    const own = yield* ownEvents(ctx, step);
    if (findEvent(own, "HandedOff") !== undefined) return handedOff;
    let checked: FieldChecked | undefined = findEvent(own, "FieldChecked");
    if (checked === undefined) {
      if (extracted.ending !== "Proposed") return yield* fail(extracted.ending, extractStep(level));
      const runEvents = yield* ownEvents(ctx, extractStep(level));
      const started = findEvent(runEvents, "RunStarted");
      const ended = findEvent(runEvents, "RunEnded");
      if (started?.bundleVersionId === undefined || ended?.ending._tag !== "Proposed") {
        return yield* new RunNotRecorded();
      }
      const settings = yield* Settings;
      const bundleVersion = yield* settings.bundleVersion(started.bundleVersionId);
      const scored = pack.scoredValues(ended.ending.proposal);
      const values = scored.map((value) => ({ field: value.field, text: value.text }));
      const received = yield* jobReceived(ctx);
      const gateway = yield* Gateway;
      const answered = yield* gateway
        .score({
          subject: { _tag: "Job", jobId: ctx.jobId },
          step,
          purpose: ctx.purpose,
          definition: fieldCheckDefinition(scored),
          images: pack.recordImages(received.event.item).slice(0, 1),
          input: (images) => ({ image: imageOf(images), values }),
          key: { executionId: ctx.executionId, stepName: step },
        })
        .pipe(Effect.catchTag(["ScoringFailed", "ScoringOutputInvalid"], () => Effect.succeed(undefined)));
      const scores = scored.map((value) => ({
        field: value.field,
        probability: answered?.answers[value.field]?.probability,
      }));
      if (answered === undefined || scores.some((score) => score.probability === undefined)) {
        yield* handOff(ctx, step, { _tag: "ScoringFailed" });
        return handedOff;
      }
      const result = pack.fieldCheck({
        scores: scores as ReadonlyArray<{ readonly field: string; readonly probability: number }>,
        values: bundleVersion.bundle.values,
      });
      const event = yield* Schema.decodeUnknownEffect(FieldChecked)({
        _tag: "FieldChecked",
        jobId: ctx.jobId,
        runId: extracted.runId,
        level,
        scores,
        threshold: result.threshold,
        passed: result.passed,
      }).pipe(Effect.mapError(() => new PackResultInvalid()));
      checked = (yield* appendKeyed(ctx, step, event)).stored.event as FieldChecked;
    }
    if (checked.passed) return passed;
    return yield* fail("CheckFailed", step);
  });
