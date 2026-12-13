/**
 * The gateway's errors (story 14, AD-18, INV-18): field-free tags, so no provider text, prompt, output or image leaves
 * the gateway. The reason of a sealed provider failure goes to `kernel_sealed_failures_total` and to the
 * `kernel.failure.reason` attribute of the `gateway.call` span, never into the error.
 */
import { Schema } from "effect";

/** The call names a scripted model reference in live mode (AD-10 rule 4). Nothing was recorded. */
export class ScriptedInLive extends Schema.TaggedError<ScriptedInLive>()("ScriptedInLive", {}) {}

/** No provider layer serves the reference's provider yet. Nothing was recorded. */
export class ProviderUnavailable extends Schema.TaggedError<ProviderUnavailable>()("ProviderUnavailable", {}) {}

/** The bundle version holds no instructions for the identity. Nothing was recorded. */
export class InstructionsMissing extends Schema.TaggedError<InstructionsMissing>()("InstructionsMissing", {}) {}

/** An image id the call names has no stored bytes. Nothing was recorded. */
export class ImageMissing extends Schema.TaggedError<ImageMissing>()("ImageMissing", {}) {}

/** The provider failed a scoring-model call. `ModelCallFailed` was recorded first. */
export class ScoringFailed extends Schema.TaggedError<ScoringFailed>()("ScoringFailed", {}) {}

/** The scoring model left a decision unanswered or answered it out of range. `ModelCallMetered` was recorded first. */
export class ScoringOutputInvalid extends Schema.TaggedError<ScoringOutputInvalid>()("ScoringOutputInvalid", {}) {}

/**
 * The provider failed a language-model call. Gateway-internal: `run` turns it into the ending `CallFailed`, so it
 * never leaves the gateway. It is the tag the `gateway.call` span ends with.
 */
export class ProviderFailed extends Schema.TaggedError<ProviderFailed>()("ProviderFailed", {}) {}

/** The run's input carries no `budgetLimit` (story 15, AD-8). Nothing was recorded. */
export class BudgetLimitMissing extends Schema.TaggedError<BudgetLimitMissing>()("BudgetLimitMissing", {}) {}
