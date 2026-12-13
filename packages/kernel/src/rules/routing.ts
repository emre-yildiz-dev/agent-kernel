/**
 * The level rule: student or teacher for a job's decision run (step 5 `level`; AD-10, AD-14, INV-14, INV-26).
 *
 * The walk reads the ladder for the job's kind and asks the domain pack which fixed triggers fired, then hands both to
 * {@link chooseLevel}. The rule returns the level, whether the kind is earned, the triggers that fired and whether a
 * shadow run is wanted: the middle fields of `LevelChosen`. The walk adds the ids.
 *
 * - The student decides only when the job has a kind, that kind is earned and no trigger fired (REQ-074).
 * - Any fired trigger sends the job to the teacher, earned or not, and is named (REQ-381).
 * - A shadow run is wanted only when the job has a kind that is not earned (REQ-073). With no kind there is nothing to
 *   earn evidence for: teacher, no shadow, not earned (REQ-075).
 *
 * Confidence is recorded and never read here (H16, REQ-071): the input Schema has no `confidence` field.
 * The rule names a level, never a model id (AD-10). Trigger names are the pack's own opaque strings (INV-26).
 *
 * Pure (INV-14): values in, values out; it imports only `Schema` and domain modules.
 *
 * @module
 */
import type { LevelChosen } from "@kernel/domain/events/walk";
import { Kind } from "@kernel/domain/vocabulary";
import { Schema } from "effect";

/** What the level rule reads: the job's kind if it has one, the ladder's earned state, the triggers that fired. */
export const RoutingInput = Schema.Struct({
  kind: Schema.optionalKey(Kind),
  earned: Schema.Boolean,
  triggers: Schema.Array(Schema.NonEmptyString),
});
export type RoutingInput = typeof RoutingInput.Type;

/** The fields of `LevelChosen` the rule decides. */
export type LevelChoice = Pick<LevelChosen, "level" | "earned" | "triggers" | "shadow">;

/** Chooses the level of a job's decision run, and whether the student shadows it. */
export const chooseLevel = (input: RoutingInput): LevelChoice => {
  const hasKind = input.kind !== undefined;
  const earned = hasKind && input.earned;
  const triggers = [...input.triggers];
  return {
    level: earned && triggers.length === 0 ? "student" : "teacher",
    earned,
    triggers,
    shadow: hasKind && !earned,
  };
};
