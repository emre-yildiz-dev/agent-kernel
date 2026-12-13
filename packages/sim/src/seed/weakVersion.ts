/**
 * The weak student version (story 52, REQ-205; architecture, "How a weak student is expressed"; AD-10 point 2): the
 * live bundle version's scripted model reference with one error profile appended. The profile answers every receipt of
 * the weak sub-kind wrong at the decide step, and a wrong decision on that sub-kind always accepts (its profile's
 * `wrongOutcome`), so the weak version accepts every receipt of the sub-kind and answers right everywhere else.
 *
 * No model id appears here (INV-10): the model id is read from the live version's reference, and only the profile is
 * appended. The profile names the kind in full, since profiles are parsed from the right. Story 53 reuses this module.
 */
import type { ModelReference } from "@kernel/domain/vocabulary";
import { Effect, Schema } from "effect";
import { stepNames } from "../receipts/steps.js";
import { providerName } from "../scripted/provider.js";
import { DRILL_KIND, WEAK_SUB_KIND } from "./history.js";

/** The live bundle version's student is not on the scripted provider: no error profile can make it weak. */
export class StudentNotScripted extends Schema.TaggedError<StudentNotScripted>()("StudentNotScripted", {}) {}

/** The error profile of the weak version: every receipt of the weak sub-kind of the drill's kind, at decide. */
export const weakProfile = `+${DRILL_KIND}/${WEAK_SUB_KIND}/${stepNames.decide}@100`;

/** The weak version's model reference: `reference` with the weak profile appended; refused unless scripted. */
export const weakModelOf = (reference: ModelReference): Effect.Effect<ModelReference, StudentNotScripted> =>
  reference.provider === providerName
    ? Effect.succeed({ provider: reference.provider, modelId: `${reference.modelId}${weakProfile}` })
    : Effect.fail(new StudentNotScripted());
