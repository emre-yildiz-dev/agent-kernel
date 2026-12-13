import { describe, expect, it } from "@effect/vitest";
import { isWrong, parseModelId } from "@kernel/sim/scripted/errorProfile";
import { Effect, Option } from "effect";
import { DecisionModel, LanguageModel } from "effect/ai";
import {
  ImageCheck,
  imageA,
  imagePrompt,
  keyPrompt,
  ReceiptDecision,
  ReceiptFields,
  rowA,
  rowB,
  scripted,
  WEAK_DINNER_DECIDE,
  WEAK_DINNER_EXTRACT,
} from "./fixtures.js";

describe("a weak model id (REQ-068)", () => {
  it.effect("gives the same wrong answer to the same call twice", () =>
    Effect.gen(function* () {
      const call = LanguageModel.generateObject({ prompt: imagePrompt(imageA), schema: ReceiptFields });
      const first = yield* call;
      const second = yield* call;
      expect(first.value).toEqual(rowA.answers.extract?.wrong);
      expect(second.value).toEqual(first.value);
    }).pipe(Effect.provide(scripted(WEAK_DINNER_EXTRACT))),
  );

  it.effect("gives the same answer on a fresh table", () =>
    Effect.gen(function* () {
      const call = LanguageModel.generateObject({ prompt: imagePrompt(imageA), schema: ReceiptFields });
      const first = yield* call.pipe(Effect.provide(scripted(WEAK_DINNER_EXTRACT)));
      const second = yield* call.pipe(Effect.provide(scripted(WEAK_DINNER_EXTRACT)));
      expect(second.value).toEqual(first.value);
    }),
  );
});

describe("the scope of an error profile (REQ-258)", () => {
  it.effect("is wrong only for its sub-kind at its step", () =>
    Effect.gen(function* () {
      const decideA = yield* LanguageModel.generateObject({ prompt: keyPrompt("R-0001"), schema: ReceiptDecision });
      const decideB = yield* LanguageModel.generateObject({ prompt: keyPrompt("R-0002"), schema: ReceiptDecision });
      const extractA = yield* LanguageModel.generateObject({ prompt: imagePrompt(imageA), schema: ReceiptFields });
      expect(decideA.value).toEqual(rowA.answers.decide?.wrong);
      expect(decideB.value).toEqual(rowB.answers.decide?.right);
      expect(extractA.value).toEqual(rowA.answers.extract?.right);
    }).pipe(Effect.provide(scripted(WEAK_DINNER_DECIDE))),
  );

  it.effect("covers a decision key of the scoring model", () =>
    Effect.gen(function* () {
      const { answers } = yield* DecisionModel.decide(ImageCheck, {
        input: { photo: { mediaType: "image/jpeg", data: imageA } },
      });
      expect(answers.category.label).toBe(rowA.answers.category?.wrong);
      expect(answers.legible.probability).toBe(rowA.answers.legible?.right);
    }).pipe(Effect.provide(scripted("student+meals/*/category@100"))),
  );

  it.effect("fails an unparsable model id with InvalidRequestError", () =>
    Effect.gen(function* () {
      const error = yield* LanguageModel.generateObject({ prompt: imagePrompt(imageA), schema: ReceiptFields }).pipe(
        Effect.flip,
      );
      expect(error.reason._tag).toBe("InvalidRequestError");
    }).pipe(Effect.provide(scripted("student+meals/extract@100"))),
  );

  it("parses names, wildcards and percentages", () => {
    expect(Option.isSome(parseModelId("student"))).toBe(true);
    expect(Option.getOrThrow(parseModelId("student+*/*/decide@25+meals/team-lunch/extract@100")).profiles).toEqual([
      { kind: "*", subKind: "*", step: "decide", percent: 25 },
      { kind: "meals", subKind: "team-lunch", step: "extract", percent: 100 },
    ]);
    for (const bad of ["", "+meals/x/decide@10", "student+meals/x/decide@101", "student+meals/x/decide", "s+a/b@5"]) {
      expect(Option.isNone(parseModelId(bad))).toBe(true);
    }
  });

  it("is a fixed function of model id, step and receipt", () => {
    const rows = Array.from({ length: 200 }, (_, index) => ({ ...rowA, receiptNumber: `R-${index}` }));
    const half = "student+meals/*/decide@50";
    const draws = rows.map((row) => Option.getOrThrow(isWrong(half, "decide", row)));
    expect(rows.map((row) => Option.getOrThrow(isWrong(half, "decide", row)))).toEqual(draws);
    const wrong = draws.filter(Boolean).length;
    expect(wrong).toBeGreaterThan(60);
    expect(wrong).toBeLessThan(140);
    expect(rows.some((row) => Option.getOrThrow(isWrong("student+meals/*/decide@0", "decide", row)))).toBe(false);
    expect(rows.every((row) => Option.getOrThrow(isWrong("student+*/*/*@100", "anything", row)))).toBe(true);
    expect(rows.some((row) => Option.getOrThrow(isWrong(half, "extract", row)))).toBe(false);
  });
});
