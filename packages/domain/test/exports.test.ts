import { describe, expect, it } from "@effect/vitest";
import { Exit, Schema, type SchemaAST } from "effect";
import { decisionOf } from "../src/messages/out/decision.js";
import { answerExportOf } from "../src/messages/out/exports/answer.js";
import { EnergyExport } from "../src/messages/out/exports/energy.js";
import {
  FinanceQueueDay,
  FinanceQueueRow,
  financeQueueChoicesOf,
  financeQueueExportOf,
} from "../src/messages/out/exports/financeQueue.js";
import { recordExportOf, recordExportsOf } from "../src/messages/out/exports/index.js";
import { QuestionsPerDay, SessionExport } from "../src/messages/out/exports/session.js";
import { UpdateNotice } from "../src/messages/out/exports/updates.js";
import { HandOff } from "../src/messages/out/handOff.js";
import { NonNegativeInt, TrustLabel } from "../src/numbers.js";
import { BudgetLimit } from "../src/proposals.js";
import { RowCap } from "../src/query.js";
import { WorkingDay } from "../src/vocabulary.js";
import { exportSamples } from "./fixtures/exportSamples.js";
import { testPack } from "./fixtures/testPack.js";
import { decode, SHA256, UUID7, UUID7_B } from "./helpers.js";

/** Encodes a value of the Schema's type with the default options (no `strict`). */
const encodes = (schema: Schema.Top, value: unknown): boolean =>
  Exit.isSuccess(Schema.encodeUnknownExit(schema as Schema.Codec<unknown, unknown>)(value));

/** The same through the JSON codec the HTTP layer uses. */
const encodesJson = (schema: Schema.Top, value: unknown): boolean =>
  encodes(Schema.toCodecJson(schema as Schema.Codec<unknown, unknown>), value);

const fromJson = <S extends Schema.Top>(schema: S, input: unknown): S["Type"] =>
  decode(Schema.toCodecJson(schema as unknown as Schema.Codec<S["Type"], unknown>), input);

describe("the blind finance queue (REQ-031)", () => {
  const FinanceQueueExport = financeQueueExportOf(testPack);
  const row = { jobId: UUID7, imageIds: [SHA256], workingDay: 3, choices: "c".repeat(64) };
  const empty = { _tag: "financeQueue", rows: [], days: [], choices: [] };
  const leaks: ReadonlyArray<readonly [string, unknown]> = [
    ["decision", "yes"],
    ["reason", "Within the limit."],
    ["level", "student"],
    ["confidence", 0.97],
    // An extracted field of the stub pack's reading.
    ["title", "Taxi"],
    // A policy version, by id or by number (REQ-552).
    ["policyVersionId", UUID7],
    ["number", { value: 3, label: "counted" }],
  ];

  it("encodes the plain row, alone, in the export and as JSON", () => {
    expect(encodes(FinanceQueueRow, row)).toBe(true);
    expect(encodes(FinanceQueueExport, { ...empty, rows: [row] })).toBe(true);
    expect(encodesJson(FinanceQueueExport, { ...empty, rows: [row] })).toBe(true);
    expect(encodesJson(recordExportOf(testPack), { ...empty, rows: [row] })).toBe(true);
  });

  it.each(leaks)("refuses a row that carries %s", (key, value) => {
    const leaky = { ...row, [key]: value };
    expect(encodes(FinanceQueueRow, leaky)).toBe(false);
    expect(encodes(FinanceQueueExport, { ...empty, rows: [leaky] })).toBe(false);
    expect(encodesJson(FinanceQueueExport, { ...empty, rows: [leaky] })).toBe(false);
    expect(encodesJson(recordExportOf(testPack), { ...empty, rows: [leaky] })).toBe(false);
  });

  it("names nothing but the job, its images, the working day and its choice set's key", () => {
    expect(Object.keys(FinanceQueueRow.fields).sort()).toEqual(["choices", "imageIds", "jobId", "workingDay"]);
    // The key is a content hash: 64 lower-case hex digits, nothing else.
    for (const choices of ["C".repeat(64), "c".repeat(63), UUID7, 3]) {
      expect(encodesJson(FinanceQueueRow, { ...row, choices }), String(choices)).toBe(false);
    }
  });

  it("REQ-552: a choice set holds its key, the pack's policy and categories, and refuses any other key", () => {
    const set = { key: "c".repeat(64), policy: { rules: [{ id: "r1" }] }, categories: ["plain"] };
    expect(Object.keys(financeQueueChoicesOf(testPack).fields).sort()).toEqual(["categories", "key", "policy"]);
    expect(encodesJson(FinanceQueueExport, { ...empty, rows: [row], choices: [set] })).toBe(true);
    for (const [key, value] of leaks) {
      expect(encodesJson(FinanceQueueExport, { ...empty, choices: [{ ...set, [key]: value }] }), key).toBe(false);
    }
    // The policy is the pack's: a policy it refuses is refused here.
    expect(encodesJson(FinanceQueueExport, { ...empty, choices: [{ ...set, policy: { rules: [] } }] })).toBe(false);
    expect(encodesJson(FinanceQueueExport, { ...empty, choices: [{ ...set, categories: [] }] })).toBe(false);
  });

  it("REQ-454, REQ-553: a day carries its working day, drawn and judged counted, and its excess over the capacity only", () => {
    const counted = (value: number) => ({ value, label: "counted" });
    const over = { workingDay: 3, drawn: counted(90), judged: counted(12), excess: counted(35) };
    const within = { workingDay: 4, drawn: counted(12), judged: counted(5) };
    expect(Object.keys(FinanceQueueDay.fields).sort()).toEqual(["drawn", "excess", "judged", "workingDay"]);
    expect(encodesJson(FinanceQueueExport, { ...empty, rows: [row], days: [over, within] })).toBe(true);
    // A count without its label is refused.
    expect(encodesJson(FinanceQueueDay, { ...within, drawn: 12 })).toBe(false);
    // A day refuses a key it does not name, and so does the export.
    expect(encodesJson(FinanceQueueDay, { ...within, stratum: "solo" })).toBe(false);
    expect(encodesJson(FinanceQueueExport, { ...empty, strata: ["solo"] })).toBe(false);
    expect(encodesJson(recordExportOf(testPack), { ...empty, days: [{ ...within, level: 1 }] })).toBe(false);
  });

  it("REQ-547: carries the latest closed working day, or no key before the first close", () => {
    const closed = { ...empty, rows: [row], closedThrough: 3 };
    expect(encodesJson(FinanceQueueExport, closed)).toBe(true);
    expect(encodesJson(recordExportOf(testPack), closed)).toBe(true);
    expect(fromJson(FinanceQueueExport, empty)).not.toHaveProperty("closedThrough");
    expect(FinanceQueueExport.fields.closedThrough.ast.context?.isOptional).toBe(true);
    // A working day, nothing else: not a negative day, not a fraction, not a value with a label.
    for (const closedThrough of [-1, 2.5, "3", { value: 3, label: "counted" }]) {
      expect(encodesJson(FinanceQueueExport, { ...closed, closedThrough }), String(closedThrough)).toBe(false);
    }
  });
});

describe("the update stream carries ids only (REQ-032)", () => {
  it("encodes an ids-only notice and refuses one with a payload", () => {
    const notice = { _tag: "updates", eventId: UUID7, subject: { _tag: "Job", jobId: UUID7_B } };
    expect(encodes(UpdateNotice, notice)).toBe(true);
    expect(encodes(UpdateNotice, { _tag: "updates", eventId: UUID7 })).toBe(true);
    expect(encodes(UpdateNotice, { ...notice, payload: { outcome: "yes" } })).toBe(false);
    expect(encodesJson(UpdateNotice, { ...notice, payload: { outcome: "yes" } })).toBe(false);
    expect(encodesJson(recordExportOf(testPack), { ...notice, payload: { outcome: "yes" } })).toBe(false);
  });
});

// ── REQ-033: every number in an export sits inside a labelled type ───────────────────────────────────────────────

/**
 * Number nodes allowed outside a label: the working day, the row cap, a run's budget limit (a setting it was handed,
 * story 69) and the session's daily question limit (a setting, story 70) are not metered (AD-9), a setting's value is
 * free JSON.
 */
const toleratedChecks = [WorkingDay.ast.checks, RowCap.ast.checks, BudgetLimit.ast.checks, QuestionsPerDay.ast.checks];

/**
 * Whether a number's checks are one tolerated type's, compared by each check's own function: a description added to
 * the type (story 69 fix: the planned query's catalogue descriptions) copies its last check with the same function.
 */
const isTolerated = (checks: SchemaAST.Checks): boolean =>
  toleratedChecks.some(
    (tolerated) =>
      tolerated !== undefined &&
      tolerated.length === checks.length &&
      tolerated.every((check, i) => {
        const other = checks[i];
        return other !== undefined && "run" in check && "run" in other && check.run === other.run;
      }),
  );

/** A Struct with a required `label: TrustLabel` is a labelled number: everything inside it carries the label. */
const isLabelled = (ast: SchemaAST.Objects): boolean =>
  ast.propertySignatures.some(
    (property) =>
      property.name === "label" && property.type.context?.isOptional !== true && property.type === TrustLabel.ast,
  );

/** The paths of every number node outside a labelled type. */
const bareNumbers = (ast: SchemaAST.AST, path = "$", seen: Set<SchemaAST.AST> = new Set()): ReadonlyArray<string> => {
  if (seen.has(ast)) return [];
  seen.add(ast);
  if (ast === Schema.Json.ast) return [];
  switch (ast._tag) {
    case "Number":
      return ast.checks !== undefined && isTolerated(ast.checks) ? [] : [path];
    case "Literal":
      return typeof ast.literal === "number" ? [path] : [];
    case "Declaration":
      return ast.typeParameters.flatMap((parameter, i) => bareNumbers(parameter, `${path}<${i}>`, seen));
    case "Objects":
      if (isLabelled(ast)) return [];
      return [
        ...ast.propertySignatures.flatMap((property) =>
          bareNumbers(property.type, `${path}.${String(property.name)}`, seen),
        ),
        ...ast.indexSignatures.flatMap((index) => bareNumbers(index.type, `${path}[*]`, seen)),
      ];
    case "Union":
      return ast.types.flatMap((member, i) => bareNumbers(member, `${path}|${i}`, seen));
    case "Arrays":
      return [...ast.elements, ...ast.rest].flatMap((element) => bareNumbers(element, `${path}[]`, seen));
    case "Suspend":
      return bareNumbers(ast.thunk(), path, seen);
    default:
      return [];
  }
};

describe("labels in exports (REQ-033)", () => {
  it("flags a bare count and passes a labelled one (control)", () => {
    expect(bareNumbers(Schema.Struct({ n: NonNegativeInt }).ast)).toEqual(["$.n"]);
    expect(bareNumbers(Schema.Struct({ n: Schema.optionalKey(Schema.Number) }).ast)).toEqual(["$.n"]);
    expect(bareNumbers(Schema.Struct({ n: Schema.Struct({ value: NonNegativeInt, label: TrustLabel }) }).ast)).toEqual(
      [],
    );
    expect(
      bareNumbers(
        Schema.Struct({ n: Schema.Struct({ value: NonNegativeInt, label: Schema.optionalKey(TrustLabel) }) }).ast,
      ),
    ).toEqual(["$.n.value"]);
    expect(bareNumbers(Schema.Struct({ d: Schema.optionalKey(WorkingDay), v: Schema.Json }).ast)).toEqual([]);
  });

  it("finds no bare number in any export or out message built from the stub pack", () => {
    const schemas: ReadonlyArray<Schema.Top> = [
      ...recordExportsOf(testPack),
      decisionOf(testPack),
      HandOff,
      recordExportOf(testPack),
    ];
    const found = schemas.flatMap((schema, i) => bareNumbers(schema.ast, `#${i}`));
    expect(found).toEqual([]);
  });
});

describe("the energy export (REQ-350)", () => {
  it("holds energy per decision, a cost per question and distillation energy per kind", () => {
    expect(Object.keys(EnergyExport.fields)).toEqual(
      expect.arrayContaining(["perDecision", "perQuestion", "distillation", "humanMinutes"]),
    );
    expect(bareNumbers(EnergyExport.ast)).toEqual([]);
    const value = fromJson(EnergyExport, exportSamples.energy);
    expect(value.perDecision[0]?.energy.label).toBe("counted");
    expect(value.perQuestion[0]?.cost.priceListVersionId).toBe(UUID7);
    expect(value.distillation[0]?.kind).toBe("travel");
  });

  it("refuses a number without its label", () => {
    const value = fromJson(EnergyExport, exportSamples.energy);
    const unlabelled = { ...value, perQuestion: [{ questionId: UUID7, cost: { microUsd: 3 } }] };
    expect(encodes(EnergyExport, unlabelled)).toBe(false);
  });
});

describe("the answer export (REQ-299)", () => {
  const schema = answerExportOf(testPack);
  const answer = fromJson(schema, exportSamples.answer);
  if (answer.result._tag !== "Answered") throw new Error("sample is not answered");
  const answered = answer.result;

  it("encodes a full answer and a refused one", () => {
    expect(encodes(schema, answer)).toBe(true);
    expect(encodes(schema, { ...answer, result: { _tag: "Refused", refusal: "QuestionPastDailyLimit" } })).toBe(true);
    // REQ-548: no catalogue query fits is its own refusal.
    expect(encodes(schema, { ...answer, result: { _tag: "Refused", refusal: "QuestionNoQueryFits" } })).toBe(true);
    const { interpretation: _dropped, ...withoutText } = answered;
    expect(encodes(schema, { ...answer, result: withoutText })).toBe(true);
  });

  it("refuses text without the ModelInterpretation mark", () => {
    const { _tag: _mark, ...unmarked } = answered.interpretation ?? { _tag: "ModelInterpretation" };
    expect(encodes(schema, { ...answer, result: { ...answered, interpretation: unmarked } })).toBe(false);
    expect(encodes(schema, { ...answer, result: { ...answered, interpretation: "Two jobs." } })).toBe(false);
  });

  it("refuses a figure whose value lacks its label", () => {
    const figures = [{ name: "count", value: { value: 2 } }];
    expect(encodes(schema, { ...answer, result: { ...answered, figures } })).toBe(false);
    expect(encodes(schema, { ...answer, result: { ...answered, figures: [{ name: "count", value: 2 }] } })).toBe(false);
  });

  it("refuses a refusal that is not one of the four question refusals", () => {
    expect(encodes(schema, { ...answer, result: { _tag: "Refused", refusal: "ImageTooLarge" } })).toBe(false);
  });
});

describe("the session export (REQ-355)", () => {
  const session = fromJson(SessionExport, exportSamples.session);

  it("encodes a session with role and mode", () => {
    expect(encodes(SessionExport, session)).toBe(true);
  });

  it("refuses a session without mode or without role", () => {
    const { mode: _mode, ...withoutMode } = session;
    const { role: _role, ...withoutRole } = session;
    expect(encodes(SessionExport, withoutMode)).toBe(false);
    expect(encodes(SessionExport, withoutRole)).toBe(false);
  });
});
