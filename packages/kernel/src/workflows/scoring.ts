/**
 * The scoring model's questions in the walk (story 16, AD-10, AD-22): the `Decision.Definition`s the walk hands
 * `Gateway.score`. The gateway chooses no keys, so the keys are fixed here and the scripted provider answers under the
 * same words: `legible` at intake, the pack's scored field names in the field check, `category` for the kind.
 *
 * Every definition carries the item's image as `Decision.Image`, so the bytes reach the provider through the
 * gateway's image loading only (by image id), never through a step result or an event.
 */
import type { PromptImage, ScoredValue } from "@kernel/domain/pack";
import { Schema } from "effect";
import { Decision, type DecisionModel } from "effect/ai";

/** The decision keys the walk asks under. The field check's keys are the pack's scored field names. */
export const scoringKeys = { legible: "legible", category: "category" } as const;

/** The item's first image, as a `Decision.Image` value: its bytes with their media type, never a URL (AD-22). */
export const imageOf = (images: ReadonlyArray<PromptImage>): DecisionModel.Image => ({
  mediaType: images[0]?.mediaType ?? "",
  data: images[0]?.bytes ?? new Uint8Array(),
});

/** One image of the item, as the scoring model reads it. */
const ImageInput = Schema.Struct({ image: Decision.Image });

/** Intake (walk step 2): is the image a legible item of the pack's kind? */
export const intakeDefinition = Decision.make({
  input: ImageInput,
  decisions: {
    [scoringKeys.legible]: Decision.probability({
      instructions: "The image is a legible photo or scan of the item, with its printed text readable",
    }),
  },
});

/** The field check's input: the image and the values the extraction proposed, each under its field name. */
const FieldCheckInput = Schema.Struct({
  image: Decision.Image,
  values: Schema.Array(Schema.Struct({ field: Schema.String, text: Schema.String })),
});

/**
 * The field check (walk step 4): one probability per scored value, keyed by its field name. Each question's
 * instructions are the pack's statement for that value, unchanged: the kernel adds no words (AD-23 rule 10).
 */
export const fieldCheckDefinition = (scored: ReadonlyArray<ScoredValue>) =>
  Decision.make({
    input: FieldCheckInput,
    decisions: Object.fromEntries(
      scored.map((value) => [value.field, Decision.probability({ instructions: value.statement })]),
    ) as Record<string, Decision.Probability>,
  });

/** The category (walk step 4, kind): one label from the pack's closed list. */
export const categoryDefinition = (categories: readonly [string, ...Array<string>]) =>
  Decision.make({
    input: ImageInput,
    decisions: {
      [scoringKeys.category]: Decision.classify({
        instructions: "The category of the item in the image",
        criteria: Object.fromEntries(categories.map((label) => [label, null])) as Record<string, null>,
      }),
    },
  });
