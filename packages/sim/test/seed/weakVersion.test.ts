/**
 * Story 52, REQ-205, INV-10: the weak version is the live version's scripted reference with the weak profile; it
 * accepts a reject-deserving receipt of the weak sub-kind and answers right everywhere else. Model ids appear in tests
 * only (AD-10).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { DecisionProposal } from "@kernel/receipts/identities";
import { receiptReaders, stepNames } from "@kernel/sim/receipts/steps";
import { isWrong, parseModelId } from "@kernel/sim/scripted/errorProfile";
import { layer } from "@kernel/sim/scripted/provider";
import { RightAnswers } from "@kernel/sim/scripted/rightAnswers";
import { DRILL_KIND, rightOutcomeOf, seedHistory, WEAK_SUB_KIND } from "@kernel/sim/seed/history";
import { StudentNotScripted, weakModelOf, weakProfile } from "@kernel/sim/seed/weakVersion";
import { Effect, Layer, Option } from "effect";
import { LanguageModel, Prompt } from "effect/ai";

const LIVE = { provider: "scripted", modelId: "receipts-student" } as const;

const history = seedHistory(
  { kindCount: 100, otherCount: 60, kindAcceptablePercent: 80, subKindPercent: 5, wrongAcceptances: 2 },
  11,
  "WEAK",
  "2026-12-11",
);

describe("weakModelOf (REQ-205, INV-10)", () => {
  it.effect("appends the weak profile to the live version's scripted reference", () =>
    Effect.gen(function* () {
      const weak = yield* weakModelOf(LIVE);
      expect(weak).toEqual({ provider: "scripted", modelId: `receipts-student${weakProfile}` });
      expect(Option.getOrThrow(parseModelId(weak.modelId)).profiles).toEqual([
        { kind: DRILL_KIND, subKind: WEAK_SUB_KIND, step: stepNames.decide, percent: 100 },
      ]);
    }),
  );

  it.effect("refuses a student that is not scripted", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(weakModelOf({ provider: "bedrock", modelId: "some-model" }));
      expect(error).toBeInstanceOf(StudentNotScripted);
    }),
  );
});

describe("parseModelId from the right (story 52)", () => {
  it("reads a slashed kind before the sub-kind and the step", () => {
    expect(Option.getOrThrow(parseModelId("s+1000-to-5000/4.4/fuel/fuel-bonus-points/decide@100")).profiles).toEqual([
      { kind: "1000-to-5000/4.4/fuel", subKind: "fuel-bonus-points", step: "decide", percent: 100 },
    ]);
    expect(Option.getOrThrow(parseModelId("s+*/x/decide@5")).profiles[0]?.kind).toBe("*");
    for (const bad of ["s+a/*/b/decide@5", "s+a//b/decide@5", "s+a/decide@5"]) {
      expect(Option.isNone(parseModelId(bad)), bad).toBe(true);
    }
  });
});

const decide = (modelId: string, receiptNumber: string) =>
  LanguageModel.generateObject({
    prompt: Prompt.make([
      Prompt.userMessage({ content: [Prompt.textPart({ text: JSON.stringify({ receiptNumber }) })] }),
    ]),
    schema: DecisionProposal,
  }).pipe(
    Effect.map((response) => response.value.outcome),
    Effect.provide(
      layer(modelId).pipe(
        Layer.provide(
          RightAnswers.inMemory(
            history.all.map((r) => r.row),
            receiptReaders,
          ),
        ),
      ),
    ),
  );

describe("the weak model's answers (REQ-205)", () => {
  it.effect("accepts every receipt of the sub-kind, reject-deserving included, and is right elsewhere", () =>
    Effect.gen(function* () {
      const weak = yield* weakModelOf(LIVE);
      const rejectDeserving = history.all.filter(
        (r) => r.row.subKind === WEAK_SUB_KIND && rightOutcomeOf(r.row) === "reject",
      );
      expect(rejectDeserving.length).toBe(2);
      for (const receipt of history.all) {
        const outcome = yield* decide(weak.modelId, receipt.fields.receiptNumber);
        const expected = receipt.row.subKind === WEAK_SUB_KIND ? "accept" : rightOutcomeOf(receipt.row);
        expect(outcome, receipt.fields.receiptNumber).toBe(expected);
        expect(Option.getOrThrow(isWrong(weak.modelId, stepNames.extract, receipt.row))).toBe(false);
      }
    }),
  );
});

const filesUnder = (dir: string): ReadonlyArray<string> =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : name.endsWith(".ts") ? [path] : [];
  });

describe("no scripted model id literal in code (INV-10)", () => {
  const ROOT = join(import.meta.dirname, "../../../..");
  /** A `provider:model-id` reference of the scripted provider, or a model id the tests give it. */
  const LITERAL = /\bscripted:[A-Za-z0-9]|receipts-(?:student|teacher|scoring)/;

  it("finds a planted literal", () => {
    expect(LITERAL.test(`const id = "scripted:receipts-student";`)).toBe(true);
  });

  it("finds none in packages/sim/src or the seed command", () => {
    const files = [...filesUnder(join(ROOT, "packages/sim/src")), join(ROOT, "apps/cli/src/commands/seed.ts")];
    expect(files.length).toBeGreaterThan(10);
    const found = files.filter((file) => LITERAL.test(readFileSync(file, "utf8")));
    expect(found).toEqual([]);
  });
});
