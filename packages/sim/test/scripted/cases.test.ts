import { describe, expect, it } from "@effect/vitest";
import { layer } from "@kernel/sim/scripted/provider";
import { Effect, Result } from "effect";
import { DecisionModel, LanguageModel } from "effect/ai";
import {
  keyedCheck,
  keyPrompt,
  precedentAnswer,
  ReceiptDecision,
  rowB,
  rowCases,
  STRONG,
  scripted,
  table,
} from "./fixtures.js";

/** A decision call on `step` for a receipt: the structured output is named after the step. */
const callStep = (step: string, receiptNumber: string, extra = "") =>
  LanguageModel.generateObject({ prompt: keyPrompt(receiptNumber, extra), schema: ReceiptDecision, objectName: step });

const right = { outcome: "accept" };

describe("the six scripted cases (REQ-260)", () => {
  it.effect("MissingUsage: the answer comes, the usage totals do not; neighbours report usage", () =>
    Effect.gen(function* () {
      const response = yield* callStep("missingUsage", "R-0003");
      expect(response.value).toEqual(right);
      expect(response.usage.inputTokens.total).toBeUndefined();
      expect(response.usage.outputTokens.total).toBeUndefined();
      expect(response.content.find((part) => part.type === "finish")?.metadata.scripted).toBeUndefined();

      const otherRow = yield* callStep("missingUsage", "R-0002");
      const otherStep = yield* callStep("plain", "R-0003");
      expect(otherRow.usage.inputTokens.total).toBeGreaterThan(0);
      expect(otherStep.usage.inputTokens.total).toBeGreaterThan(0);

      const scoring = yield* DecisionModel.decide(keyedCheck(["legibleMissingUsage"]), {
        input: { receiptNumber: "R-0003" },
      });
      expect(scoring.answers.legibleMissingUsage.probability).toBe(0.95);
      expect(scoring.usage.inputTokens).toBeUndefined();
      expect(scoring.usage.outputTokens).toBeUndefined();
    }).pipe(Effect.provide(scripted(STRONG))),
  );

  it.effect("NoAnswer: no text, or the decision key omitted", () =>
    Effect.gen(function* () {
      const error = yield* callStep("noAnswer", "R-0003").pipe(Effect.flip);
      expect(error.reason._tag).toBe("StructuredOutputError");
      expect((yield* callStep("noAnswer", "R-0002")).value).toEqual(right);

      const settled = yield* DecisionModel.decideSettled(keyedCheck(["legibleNoAnswer", "legible"]), {
        input: { receiptNumber: "R-0003" },
      });
      const missing = settled.outcomes.legibleNoAnswer;
      expect(Result.isFailure(missing) && missing.failure.reason).toBe("Missing");
      expect(Result.isSuccess(settled.outcomes.legible)).toBe(true);
      const failed = yield* DecisionModel.decide(keyedCheck(["legibleNoAnswer"]), {
        input: { receiptNumber: "R-0003" },
      }).pipe(Effect.flip);
      expect(failed.reason._tag).toBe("InvalidOutputError");
    }).pipe(Effect.provide(scripted(STRONG))),
  );

  it.effect(
    "TransientError: the first n attempts fail retryably, then the right answer; per table, not per model",
    () =>
      Effect.gen(function* () {
        // The model layer is rebuilt for each call, as a gateway may do; the table, and its counter, stays.
        const attempt = callStep("transient", "R-0003").pipe(Effect.provide(layer(STRONG)));
        for (let n = 1; n <= 2; n++) {
          const error = yield* Effect.flip(attempt);
          expect(error.reason._tag).toBe("InternalProviderError");
          expect(error.isRetryable).toBe(true);
        }
        expect((yield* attempt).value).toEqual(right);
        expect((yield* attempt).value).toEqual(right);
        const other = yield* callStep("transient", "R-0002").pipe(Effect.provide(layer(STRONG)));
        expect(other.value).toEqual(right);
      }).pipe(Effect.provide(table())),
  );

  it.effect("MalformedOutput: text that fails the Schema, or an answer out of range", () =>
    Effect.gen(function* () {
      const error = yield* callStep("malformed", "R-0003").pipe(Effect.flip);
      expect(error.reason._tag).toBe("StructuredOutputError");
      expect((yield* callStep("malformed", "R-0002")).value).toEqual(right);

      const scoring = yield* DecisionModel.decide(keyedCheck(["legibleMalformed"]), {
        input: { receiptNumber: "R-0003" },
      }).pipe(Effect.flip);
      expect(scoring.reason._tag).toBe("InvalidOutputError");
      const neighbour = yield* DecisionModel.decide(keyedCheck(["legible"]), { input: { receiptNumber: "R-0003" } });
      expect(neighbour.answers.legible.probability).toBe(0.95);
    }).pipe(Effect.provide(scripted(STRONG))),
  );

  it.effect("UnclearClause: the case's stored answer, which holds a precedent", () =>
    Effect.gen(function* () {
      const response = yield* callStep("unclear", "R-0003");
      expect(response.value).toEqual(precedentAnswer);
      expect(response.value.precedent).toBeDefined();
      expect((yield* callStep("unclear", "R-0002")).value).toEqual(right);
      expect((yield* callStep("plain", "R-0003")).value).toEqual(right);
    }).pipe(Effect.provide(scripted(STRONG))),
  );

  it.effect("PrecedentDependent: the case answer when the prompt holds the marker, the right answer otherwise", () =>
    Effect.gen(function* () {
      const marker = rowCases.cases?.precedent;
      expect(marker?._tag).toBe("PrecedentDependent");
      const withMarker = yield* callStep("precedent", "R-0003", "\nPrecedents: precedent clause-4.2 applies");
      const without = yield* callStep("precedent", "R-0003");
      expect(withMarker.value).toEqual(precedentAnswer);
      expect(without.value).toEqual(right);
      const otherRow = yield* callStep("precedent", "R-0002", "\nPrecedents: precedent clause-4.2 applies");
      expect(otherRow.value).toEqual(rowB.answers.precedent?.right);
    }).pipe(Effect.provide(scripted(STRONG))),
  );

  it.effect("a case wins over a weak model id: its fallback is the right answer", () =>
    Effect.gen(function* () {
      const weak = "student+meals/client-dinner/*@100";
      const call = (step: string) => callStep(step, "R-0003").pipe(Effect.provide(layer(weak)));
      expect((yield* call("plain")).value).toEqual(rowCases.answers.plain?.wrong);
      expect((yield* call("missingUsage")).value).toEqual(right);
      expect((yield* call("precedent")).value).toEqual(right);
      for (let n = 1; n <= 2; n++) yield* Effect.flip(call("transient"));
      expect((yield* call("transient")).value).toEqual(right);
    }).pipe(Effect.provide(table())),
  );
});
