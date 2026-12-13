/** The shared identities answer by rule. This file takes the provider through `@kernel/test-utils`, as kernel tests do. */
import { describe, expect, it } from "@effect/vitest";
import { strict } from "@kernel/domain/decode";
import { DistillerProposal, Interpretation } from "@kernel/domain/proposals";
import { ExportName, PlannedQuery } from "@kernel/domain/query";
import {
  exportOf,
  fixedInterpretation,
  fixedQuery,
  keywords,
  layer,
  noQuery,
  RightAnswers,
} from "@kernel/test-utils/scriptedProvider";
import { Effect, Layer, Schema } from "effect";
import { LanguageModel } from "effect/ai";

const provider = layer("analyst").pipe(Layer.provide(RightAnswers.inMemory([])));

const ORIGINALS = [
  { id: "01890a5d-ac96-774b-bcce-b302099a8057", text: "A client dinner needs the client's name." },
  { id: "01890a5d-ac96-774b-bcce-b302099a8058", text: "Alcohol is not refunded." },
  { id: "01890a5d-ac96-774b-bcce-b302099a8059", text: "A taxi after 22:00 is refunded." },
];

const distillerPrompt = (lines: ReadonlyArray<string>) => [
  { role: "system" as const, content: "Merge the originals into statements, citing each." },
  { role: "user" as const, content: lines.join("\n") },
];

describe("the scripted distiller (REQ-070, REQ-558)", () => {
  it.effect("answers one statement: the originals' texts joined in order, citing every original in order", () =>
    Effect.gen(function* () {
      const { value } = yield* LanguageModel.generateObject({
        prompt: distillerPrompt(["Originals:", ...ORIGINALS.map((original) => `[${original.id}] ${original.text}`)]),
        schema: DistillerProposal,
      });
      expect(value.statements).toEqual([
        {
          text: ORIGINALS.map((original) => original.text).join(" "),
          sourceIds: ORIGINALS.map((original) => original.id),
        },
      ]);
    }).pipe(Effect.provide(provider)),
  );

  it.effect("gives no text when the prompt holds no originals", () =>
    Effect.gen(function* () {
      const error = yield* LanguageModel.generateObject({
        prompt: distillerPrompt(["Originals:"]),
        schema: DistillerProposal,
      }).pipe(Effect.flip);
      expect(error.reason._tag).toBe("StructuredOutputError");
    }).pipe(Effect.provide(provider)),
  );
});

describe("the scripted analyst (REQ-302)", () => {
  it("has a keyword for every export, and each keyword names its export", () => {
    for (const name of ExportName.literals) {
      expect(keywords[name].length).toBeGreaterThan(0);
      expect(exportOf(`Show me the ${keywords[name]}, please`)).toBe(name);
    }
  });

  it.effect("plans the same fixed query twice, which decodes strict", () =>
    Effect.gen(function* () {
      const call = LanguageModel.generateObject({
        prompt: "How much energy did the receipts of last week take?",
        schema: PlannedQuery,
      });
      const first = yield* call;
      const second = yield* call;
      expect(first.value).toEqual(fixedQuery("energy"));
      expect(second.value).toEqual(first.value);
      expect(Schema.decodeUnknownSync(PlannedQuery, strict)(JSON.parse(first.text))).toEqual(fixedQuery("energy"));
      expect(first.value).toMatchObject({ _tag: "energy", filters: {}, rowCap: 50 });
    }).pipe(Effect.provide(provider)),
  );

  it.effect("plans the Sum of microUsd for an energy question that asks a total (story 44, REQ-327)", () =>
    Effect.gen(function* () {
      const sum = {
        _tag: "energy",
        filters: { fromDay: 0 },
        aggregate: { _tag: "Sum", field: "microUsd" },
        rowCap: 50,
      };
      for (const prompt of ["What was the total energy?", "Total ENERGY of the week, please"]) {
        const { value, text } = yield* LanguageModel.generateObject({ prompt, schema: PlannedQuery });
        expect(value, prompt).toEqual(sum);
        expect(Schema.decodeUnknownSync(PlannedQuery, strict)(JSON.parse(text))).toEqual(sum);
      }
      // Without "total", energy keeps its fixed Count; "total" without energy changes nothing.
      const highest = yield* LanguageModel.generateObject({
        prompt: "Which kind's energy was highest?",
        schema: PlannedQuery,
      });
      expect(highest.value).toEqual(fixedQuery("energy"));
      const jobs = yield* LanguageModel.generateObject({ prompt: "The total of my jobs?", schema: PlannedQuery });
      expect(jobs.value).toEqual(fixedQuery("jobs"));
      const none = yield* LanguageModel.generateObject({ prompt: "What is the total?", schema: PlannedQuery });
      expect(none.value).toEqual(noQuery);
    }).pipe(Effect.provide(provider)),
  );

  it.effect("plans NoQuery for a question without a keyword (REQ-548)", () =>
    Effect.gen(function* () {
      const { value, text } = yield* LanguageModel.generateObject({
        prompt: "What is the weather?",
        schema: PlannedQuery,
      });
      expect(value).toEqual(noQuery);
      expect(value).toEqual({ _tag: "NoQuery" });
      expect(Schema.decodeUnknownSync(PlannedQuery, strict)(JSON.parse(text))).toEqual({ _tag: "NoQuery" });
    }).pipe(Effect.provide(provider)),
  );

  /** A planning prompt as the analyst's renderer lays it out: the catalogue first, the question's text alone, last. */
  const planningPrompt = (question: string, catalogue: ReadonlyArray<string>) => [
    { role: "system" as const, content: "PLANNING. Return exactly one query from the catalogue you are given." },
    { role: "user" as const, content: JSON.stringify({ questionId: ORIGINALS[0]?.id, catalogue }) },
    { role: "user" as const, content: JSON.stringify({ question }) },
  ];

  it.effect("reads the question in the last user message only: the catalogue's names never choose (story 69)", () =>
    Effect.gen(function* () {
      const catalogue = ["jobs", "trace"];
      const plan = (question: string) =>
        Effect.map(
          LanguageModel.generateObject({ prompt: planningPrompt(question, catalogue), schema: PlannedQuery }),
          (response) => response.value,
        );
      // Two questions that must plan two different exports, under one catalogue that names both.
      expect(yield* plan("Show me my jobs")).toEqual(fixedQuery("jobs"));
      expect(yield* plan("Show me the trace of my last receipt")).toEqual(fixedQuery("trace"));
      // A question that names no export plans NoQuery, though the catalogue names jobs.
      expect(yield* plan("What is the weather?")).toEqual(noQuery);
    }).pipe(Effect.provide(provider)),
  );

  it.effect("interprets with a fixed text that cites no row", () =>
    Effect.gen(function* () {
      const { value, text } = yield* LanguageModel.generateObject({
        prompt: "Rows: job-1, job-2. Question: how many jobs?",
        schema: Interpretation,
      });
      expect(value).toEqual(fixedInterpretation);
      expect(value.citedRowIds).toEqual([]);
      expect(Schema.decodeUnknownSync(Interpretation, strict)(JSON.parse(text))).toEqual(fixedInterpretation);
    }).pipe(Effect.provide(provider)),
  );
});
