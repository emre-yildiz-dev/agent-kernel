/**
 * What a renderer reads from a bundle version, and the one renderer every shared identity uses (story 8, AD-6).
 * Instructions and examples come from the bundle only (H17); a renderer adds no prose of its own. A teacher-level run
 * gets no examples, whatever the bundle holds (REQ-064).
 */

import type { PromptBundle } from "@kernel/domain/pack";
import type * as Prompt from "effect/ai/Prompt";

/** The level, the instructions and the examples of one identity in a bundle version: domain's `PromptBundle`. */
export type Bundle<I, O> = PromptBundle<I, O>;

/**
 * The prompt: the bundle's instructions as the system message, then each example as a user message and an assistant
 * message unless the level is teacher, then the input as the last user message. `show` turns an input into the user
 * message's text; it must be pure and serialise content only, never the budget limit.
 */
export const renderPrompt = <I, O>(
  bundle: Bundle<I, O>,
  show: (input: I) => string,
  input: I,
): ReadonlyArray<Prompt.MessageEncoded> => [
  { role: "system", content: bundle.instructions },
  ...(bundle.level === "teacher"
    ? []
    : bundle.examples.flatMap(
        (example): ReadonlyArray<Prompt.MessageEncoded> => [
          { role: "user", content: show(example.input) },
          { role: "assistant", content: JSON.stringify(example.proposal) },
        ],
      )),
  { role: "user", content: show(input) },
];
