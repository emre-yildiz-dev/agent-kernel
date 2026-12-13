/**
 * The scripted teacher's ruling on an unclear clause (story 108, REQ-651): a row marked unclear on the decide step gets
 * its ruling as `precedent` when the prompt holds no example turn (every teacher call), and exactly the answer it got
 * before when the prompt holds one (a student version with examples, the weak profile included). An unmarked row gets
 * exactly the answer it got before.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "@effect/vitest";
import { ImageId } from "@kernel/domain/ids";
import { layer } from "@kernel/sim/scripted/provider";
import { type RightAnswerRow, RightAnswers } from "@kernel/sim/scripted/rightAnswers";
import { Effect, Layer } from "effect";
import { LanguageModel, Prompt } from "effect/ai";
import { keyPrompt, ReceiptDecision, readers, rowA, STRONG, WEAK_DINNER_DECIDE } from "./fixtures.js";

const ruling = { policyRef: "4.2", ruling: "A client meal needs the client's company named in the reason." };

const marked: RightAnswerRow = {
  ...rowA,
  receiptNumber: "R-0108",
  imageId: ImageId.make(createHash("sha256").update("story-108").digest("hex")),
  unclear: { step: "decide", precedent: ruling },
};

const scripted = (modelId: string) =>
  layer(modelId).pipe(Layer.provide(RightAnswers.inMemory([rowA, marked], readers)));

/** The decision prompt with one example turn before the receipt, as a student version with examples renders it. */
const withExample = (receiptNumber: string) =>
  Prompt.make([
    Prompt.systemMessage({ content: "Decide the receipt under the policy." }),
    Prompt.userMessage({ content: [Prompt.textPart({ text: "An example receipt, 900 TRY" })] }),
    Prompt.assistantMessage({ content: [Prompt.textPart({ text: '{"outcome":"accept"}' })] }),
    Prompt.userMessage({ content: [Prompt.textPart({ text: `Receipt number: ${receiptNumber}\nAmount: 1200 TRY` })] }),
  ]);

const decide = (prompt: Prompt.Prompt) => LanguageModel.generateObject({ prompt, schema: ReceiptDecision });

describe("a row marked unclear (REQ-651)", () => {
  it.effect("a teacher prompt (no assistant turn) gets the stored answer plus the ruling", () =>
    Effect.gen(function* () {
      const response = yield* decide(keyPrompt("R-0108"));
      expect(response.value).toEqual({ outcome: "accept", precedent: ruling });
    }).pipe(Effect.provide(scripted(STRONG))),
  );

  it.effect("a prompt with an example turn gets exactly the stored answer", () =>
    Effect.gen(function* () {
      const response = yield* decide(withExample("R-0108"));
      expect(response.value).toEqual({ outcome: "accept" });
    }).pipe(Effect.provide(scripted(STRONG))),
  );

  it.effect("the weak profile with examples gets exactly its wrong answer; without examples, plus the ruling", () =>
    Effect.gen(function* () {
      expect((yield* decide(withExample("R-0108"))).value).toEqual({ outcome: "reject" });
      expect((yield* decide(keyPrompt("R-0108"))).value).toEqual({ outcome: "reject", precedent: ruling });
    }).pipe(Effect.provide(scripted(WEAK_DINNER_DECIDE))),
  );

  it.effect("another step of the marked row gets no ruling", () =>
    Effect.gen(function* () {
      const response = yield* LanguageModel.generateObject({
        prompt: keyPrompt("R-0108"),
        schema: ReceiptDecision,
        objectName: "other",
      }).pipe(Effect.flip);
      // The row stores no answer for that step: refused exactly as before.
      expect(response.reason._tag).toBe("InvalidRequestError");
    }).pipe(Effect.provide(scripted(STRONG))),
  );
});

describe("an unmarked row (REQ-651)", () => {
  it.effect("gets exactly the answer it got before, with or without examples", () =>
    Effect.gen(function* () {
      expect((yield* decide(keyPrompt("R-0001"))).value).toEqual({ outcome: "accept" });
      expect((yield* decide(withExample("R-0001"))).value).toEqual({ outcome: "accept" });
    }).pipe(Effect.provide(scripted(STRONG))),
  );
});
