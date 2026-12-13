import { describe, expect, it } from "@effect/vitest";
import { PolicyVersionId } from "@kernel/domain/ids";
import { type DecisionInput, type DecisionProposal, identities } from "@kernel/receipts/identities";
import { generateReceipts } from "@kernel/sim/receipts/generate";
import { simPolicy } from "@kernel/sim/receipts/policy";
import { lastReceiptNumber, receiptReaders, receiptSteps } from "@kernel/sim/receipts/steps";
import { Prompt } from "effect/ai";

const [real, exampleA, exampleB] = generateReceipts({ seed: 7, count: 3, prefix: "K1", from: "2026-11-02", days: 5 });

const inputOf = (receipt: NonNullable<typeof real>): DecisionInput => ({
  fields: receipt.fields,
  policyVersionId: PolicyVersionId.make("01938f5e-0000-7000-8000-000000000001"),
  policy: simPolicy,
  precedents: [],
  budgetLimit: 1000,
});

/** The request text the scripted provider reads: system content and text parts, joined. */
const requestText = (messages: ReturnType<typeof identities.renderDecision>) =>
  Prompt.make(messages)
    .content.flatMap((message) =>
      message.role === "system"
        ? [message.content]
        : message.role === "user" || message.role === "assistant"
          ? message.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
          : [],
    )
    .join("\n");

describe("the receipt readers", () => {
  it("map the pack's structured outputs to the steps extract and decide", () => {
    expect(receiptSteps).toEqual({ ReceiptFields: "extract", ReceiptDecision: "decide" });
    expect(receiptReaders.steps).toBe(receiptSteps);
  });

  it("read the last receipt number of a decision prompt whose examples carry others", () => {
    if (real === undefined || exampleA === undefined || exampleB === undefined) throw new Error("three receipts");
    const proposal = exampleA.row.answers.decide?.right as unknown as DecisionProposal;
    const text = requestText(
      identities.renderDecision(inputOf(real), {
        level: "student",
        instructions: "Decide.",
        examples: [
          { input: inputOf(exampleA), proposal },
          { input: inputOf(exampleB), proposal },
        ],
      }),
    );
    expect(text).toContain(exampleA.fields.receiptNumber);
    expect(text).toContain(exampleB.fields.receiptNumber);
    expect(receiptReaders.key(text)).toBe(real.fields.receiptNumber);
  });

  it("read no key from a text without a receipt number, and unescape JSON", () => {
    expect(lastReceiptNumber("{}")).toBeUndefined();
    expect(lastReceiptNumber('{"receiptNumber":"A-1"} {"receiptNumber" : "B\\"2"}')).toBe('B"2');
  });

  it("read no key, and do not throw, when the value holds an invalid escape", () => {
    expect(() => lastReceiptNumber('{"receiptNumber":"\\q"}')).not.toThrow();
    expect(lastReceiptNumber('{"receiptNumber":"\\q"}')).toBeUndefined();
  });
});
