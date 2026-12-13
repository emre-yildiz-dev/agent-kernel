/**
 * Token counts of the scripted provider (story 9, AD-9). There is no tokenizer: a count is the prompt's UTF-8 byte
 * length divided by four, rounded up. It is labelled `estimated` and names the source `scripted`.
 */
import type { TokenCount } from "@kernel/domain/numbers";

const encoder = new TextEncoder();

/** The estimated token count of `text`: ceil(UTF-8 bytes / 4). */
export const estimateTokens = (text: string): TokenCount => ({
  value: Math.ceil(encoder.encode(text).length / 4),
  label: "estimated",
  source: "scripted",
});
