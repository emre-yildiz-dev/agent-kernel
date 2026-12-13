/**
 * Walk step 5, `level` (story 17, REQ-107, REQ-108, REQ-117, REQ-449, REQ-510): the level of the job's decision run.
 * Every read of changeable state happens here and is recorded in `LevelChosen`: the serving bundle version (the
 * context's, else the live one), the job's policy version, the seen lookup, the ladder for the kind. The pack fires
 * its fixed triggers; `chooseLevel` (rules/routing) decides. `LevelChosen` is decoded against its Schema before it is
 * appended.
 *
 * A rerun returns the level recorded in `LevelChosen` and reads nothing again (REQ-117): a ladder changed between two
 * engine builds does not change a level already chosen.
 */
import { LevelChosen } from "@kernel/domain/events/walk";
import type { DomainPack } from "@kernel/domain/pack";
import { Level } from "@kernel/domain/vocabulary";
import { DateTime, Effect, Schema } from "effect";
import { Ladder } from "../../ladder/Ladder.js";
import { chooseLevel } from "../../rules/routing.js";
import { Settings } from "../../settings/Settings.js";
import { seenEarlier } from "../seen.js";
import {
  appendKeyed,
  findEvent,
  jobReceived,
  ownEvents,
  PackResultInvalid,
  proposedFields,
  RunNotRecorded,
  type WalkContext,
} from "./context.js";
import { kindStep } from "./kind.js";

export const levelStep = "level";

/** The chosen level and whether the student shadows it. Tags only (INV-5). */
export const LevelResult = Schema.Struct({ level: Level, shadow: Schema.Boolean });
export type LevelResult = typeof LevelResult.Type;

const resultOf = (chosen: LevelChosen): LevelResult => ({ level: chosen.level, shadow: chosen.shadow });

/** `fieldsLevel` is the level of the extraction whose fields passed the field check. */
export const level = (pack: DomainPack, ctx: WalkContext, fieldsLevel: Level) =>
  Effect.gen(function* () {
    const own = yield* ownEvents(ctx, levelStep);
    const recorded = findEvent(own, "LevelChosen");
    if (recorded !== undefined) return resultOf(recorded);

    const derived = findEvent(yield* ownEvents(ctx, kindStep), "KindDerived");
    if (derived === undefined) return yield* new RunNotRecorded();
    const fields = yield* proposedFields(ctx, fieldsLevel);
    const received = yield* jobReceived(ctx);
    const settings = yield* Settings;
    const bundle =
      ctx.bundleVersionId === undefined
        ? yield* settings.liveBundle
        : yield* settings.bundleVersion(ctx.bundleVersionId);
    const policy = yield* settings.policyVersion(received.event.policyVersionId);
    const key = pack.seenKey(fields);
    const seen =
      key === undefined ? false : yield* seenEarlier({ jobId: ctx.jobId, position: received.position, key, pack });
    const triggers = pack.fireTriggers({
      fields,
      values: bundle.bundle.values,
      policy: policy.policy,
      seen,
      policyNewer: DateTime.isGreaterThan(policy.storedAt, bundle.approvedAt),
    });
    // No ladder read without a kind: there is nothing to have earned.
    const earned = derived.kind === undefined ? false : yield* (yield* Ladder).earned(derived.kind);
    const choice = chooseLevel({ ...(derived.kind === undefined ? {} : { kind: derived.kind }), earned, triggers });
    const event = yield* Schema.decodeUnknownEffect(LevelChosen)({
      _tag: "LevelChosen",
      jobId: ctx.jobId,
      ...choice,
      bundleVersionId: bundle.bundleVersionId,
    }).pipe(Effect.mapError(() => new PackResultInvalid()));
    const { stored } = yield* appendKeyed(ctx, levelStep, event);
    return resultOf(stored.event as LevelChosen);
  });
