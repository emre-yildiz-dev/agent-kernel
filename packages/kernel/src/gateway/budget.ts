/**
 * The budget's pure parts (story 15, AD-8, REQ-090, REQ-091, REQ-489): a run's limit read from its input, the
 * estimated size (text and images) and input cost of a prompt, the output cap a remainder buys, and the backoff
 * between attempts of a transient failure. Money is integer micro-USD, as in `priceList.ts`.
 */
import { type LabelledCount, NonNegativeInt } from "@kernel/domain/numbers";
import type { ModelReference } from "@kernel/domain/vocabulary";
import { Duration, Option, Schema } from "effect";
import { Prompt } from "effect/ai";
import { type Price, type PriceList, priceOf } from "./priceList.js";

const MILLION = 1_000_000n;

const BudgetInput = Schema.Struct({ budgetLimit: NonNegativeInt });
const decodeBudget = Schema.decodeUnknownOption(BudgetInput);

/**
 * A run's limit in micro-USD, from its input's `budgetLimit` (AD-8: a run reads its limit in its input). Undefined
 * when the input carries none.
 */
export const limitOf = (input: unknown): number | undefined =>
  Option.match(decodeBudget(input), { onNone: () => undefined, onSome: (decoded) => decoded.budgetLimit });

/** The measured size of a prompt: its text in UTF-8 bytes, and its file parts (images), counted. */
export interface PromptSize {
  readonly textBytes: number;
  readonly files: number;
}

const encoder = new TextEncoder();

/** The size of a prompt: UTF-8 bytes of its system and text parts, and the number of its file parts. */
export const promptSizeOf = (prompt: Prompt.RawInput): PromptSize => {
  let textBytes = 0;
  let files = 0;
  for (const message of Prompt.make(prompt).content) {
    if (message.role === "system") {
      textBytes += encoder.encode(message.content).length;
    } else if (message.role === "user" || message.role === "assistant") {
      for (const part of message.content) {
        if (part.type === "text") textBytes += encoder.encode(part.text).length;
        else if (part.type === "file") files += 1;
      }
    }
  }
  return { textBytes, files };
};

/**
 * The estimated input tokens of a prompt, with no tokenizer (AD-8): ceil(UTF-8 bytes of the system and text parts / 4)
 * plus `perImage` tokens for each file part (image), labelled `estimated` (AD-9). `perImage` is the setting
 * `imageEstimateTokens`. A real provider bills an image by its own rule; the stop after the call (REQ-092), on the
 * provider's usage, catches whatever this estimate misses.
 */
export const promptTokensOf = (prompt: Prompt.RawInput, perImage: number): LabelledCount =>
  tokensOfSize(promptSizeOf(prompt), perImage);

/** The estimated input tokens of a measured prompt (see `promptTokensOf`). */
export const tokensOfSize = (size: PromptSize, perImage: number): LabelledCount => ({
  value: Math.ceil(size.textBytes / 4) + size.files * perImage,
  label: "estimated",
});

/** The input cost of `tokens` for a reference: ceil(tokens x input price / 1,000,000). Undefined when unpriced. */
export const estimatedInputCost = (reference: ModelReference, tokens: number, list: PriceList): number | undefined => {
  const price = priceOf(reference, list);
  if (price === undefined) return undefined;
  return Number((BigInt(tokens) * BigInt(price.inputMicroUsdPerMillion) + MILLION - 1n) / MILLION);
};

/**
 * The output tokens a call may produce (AD-8, REQ-514): the smaller of what a remainder of micro-USD buys,
 * floor(remainder x 1,000,000 / output price), and the model's own maximum (`maxOutputTokens` of its price-list
 * entry). The maximum alone when the output price is zero. Undefined when the reference is unpriced (no cap). The cap
 * ignores input cost on purpose: AD-8's overshoot is the input of the last call.
 */
export const outputCapOf = (
  remainderMicroUsd: number,
  reference: ModelReference,
  list: PriceList,
): number | undefined => capOfPrice(remainderMicroUsd, priceOf(reference, list));

const capOfPrice = (remainderMicroUsd: number, price: Price | undefined): number | undefined => {
  if (price === undefined) return undefined;
  if (price.outputMicroUsdPerMillion === 0) return price.maxOutputTokens;
  const remainder = BigInt(Math.max(0, remainderMicroUsd));
  const bought = Number((remainder * MILLION) / BigInt(price.outputMicroUsdPerMillion));
  return Math.min(bought, price.maxOutputTokens);
};

/** The wait before the attempt after attempt `attempt` (0-based) failed transiently: 1 s, 2 s, 4 s, … */
export const backoffOf = (attempt: number): Duration.Duration => Duration.seconds(2 ** attempt);
