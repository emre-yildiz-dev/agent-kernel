/**
 * The simulation's receipts in the `sim` schema (story 34, REQ-155, REQ-343, INV-25): generated, written, and read
 * back by the scripted provider through the database-backed `RightAnswers`.
 */
import { createHash } from "node:crypto";
import { assert, expect, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { simRightAnswers } from "@kernel/db/schema/sim";
import { ImageId, PolicyVersionId } from "@kernel/domain/ids";
import { type DecisionInput, DecisionProposal, ExtractionProposal, identities } from "@kernel/receipts/identities";
import { rules } from "@kernel/receipts/rules";
import { generateReceipts, type SyntheticReceipt } from "@kernel/sim/receipts/generate";
import { simPolicy } from "@kernel/sim/receipts/policy";
import { SimRepository, SimStoreFailed, WRITE_CHUNK_ROWS } from "@kernel/sim/receipts/repository";
import { decisionKeys, stepNames } from "@kernel/sim/receipts/steps";
import { rightAnswersFromDatabase } from "@kernel/sim/scripted/database";
import { layer as scriptedLayer } from "@kernel/sim/scripted/provider";
import { RightAnswerRow } from "@kernel/sim/scripted/rightAnswers";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { sql } from "drizzle-orm";
import { Effect, Layer, Schema } from "effect";
import { AiError, Decision, DecisionModel, LanguageModel } from "effect/ai";

/** A scripted model id with no error profile (AD-10: model ids appear in tests only). */
const STUDENT = "student";
const MAX_IMAGE_BYTES = 3_000_000;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47];
const POLICY_VERSION = PolicyVersionId.make("01938f5e-0000-7000-8000-000000000034");

const generate = (seed: number, prefix: string, count = 100) =>
  generateReceipts({ seed, count, prefix, from: "2026-11-02", days: 10 });

const writeRows = (rows: ReadonlyArray<RightAnswerRow>) =>
  Effect.gen(function* () {
    const repository = yield* SimRepository;
    yield* repository.write(rows);
  }).pipe(Effect.provide(SimRepository.layer));

const write = (receipts: ReadonlyArray<SyntheticReceipt>) => writeRows(receipts.map((r) => r.row));

/** `count` rows copied from one generated row, each with its own receipt number and image id: no image is drawn. */
const smallRows = (prefix: string, count: number): ReadonlyArray<RightAnswerRow> => {
  const [template] = generate(1, prefix, 1);
  if (template === undefined) throw new Error("a receipt");
  return Array.from({ length: count }, (_, i) => {
    const receiptNumber = `${prefix}-${String(i + 1).padStart(6, "0")}`;
    return {
      ...template.row,
      receiptNumber,
      imageId: ImageId.make(createHash("sha256").update(receiptNumber).digest("hex")),
    };
  });
};

const counts = Effect.gen(function* () {
  const db = yield* Db;
  const [row] = yield* db
    .select({
      rows: sql<number>`count(*)::int`,
      numbers: sql<number>`count(distinct ${simRightAnswers.answer}->>'receiptNumber')::int`,
    })
    .from(simRightAnswers);
  return row ?? { rows: -1, numbers: -1 };
});

const provider = scriptedLayer(STUDENT).pipe(Layer.provide(rightAnswersFromDatabase));

const decisionInput = (receipt: SyntheticReceipt): DecisionInput => ({
  fields: receipt.fields,
  policyVersionId: POLICY_VERSION,
  policy: simPolicy,
  precedents: [],
  budgetLimit: 10_000,
});

/** The scoring model's checks of a receipt image. */
const ImageCheck = Decision.make({
  input: Schema.Struct({ photo: Decision.Image }),
  decisions: {
    [decisionKeys.legible]: Decision.probability({ instructions: "`photo` is a legible receipt" }),
    [decisionKeys.amount]: Decision.probability({ instructions: "`photo` shows this amount" }),
    [decisionKeys.date]: Decision.probability({ instructions: "`photo` shows this date" }),
    [decisionKeys.category]: Decision.classify({
      instructions: "The category of the receipt in `photo`",
      criteria: Object.fromEntries(rules.categories.map((category) => [category, category])),
    }),
  },
});

layer(freshDatabaseLayer("sim_receipts"), { timeout: 120_000 })("the simulation's receipts", (it) => {
  const first = generate(34, "A1");

  it.effect("REQ-155: 100 generated receipts are 100 rows with 100 distinct receipt numbers", () =>
    Effect.gen(function* () {
      yield* write(first);
      const { rows, numbers } = yield* counts;
      assert.strictEqual(rows, 100);
      assert.strictEqual(numbers, 100);

      const db = yield* Db;
      const stored = yield* db
        .select({ imageId: simRightAnswers.imageId, kind: simRightAnswers.kind, answer: simRightAnswers.answer })
        .from(simRightAnswers);
      for (const row of stored) {
        const decoded = Schema.decodeUnknownSync(RightAnswerRow)(row.answer);
        assert.strictEqual(decoded.imageId, row.imageId);
        assert.strictEqual(decoded.kind, row.kind);
      }
      const byNumber = new Map(first.map((r) => [r.row.receiptNumber, r.row]));
      for (const row of stored) {
        const decoded = Schema.decodeUnknownSync(RightAnswerRow)(row.answer);
        expect(decoded).toEqual(byNumber.get(decoded.receiptNumber));
      }
    }),
  );

  it("REQ-343: every image is a PNG under 3,000,000 bytes", () => {
    for (const receipt of first) {
      expect(Array.from(receipt.image.subarray(0, 4))).toEqual(PNG_SIGNATURE);
      expect(receipt.image.length).toBeLessThan(MAX_IMAGE_BYTES);
    }
  });

  it.effect("INV-25: writing the same receipts again fails with SimStoreFailed and stores nothing", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(write(first));
      assert.instanceOf(error, SimStoreFailed);
      assert.deepStrictEqual(yield* counts, { rows: 100, numbers: 100 });
    }),
  );

  it.effect("a repeated receipt number on another image fails the write", () =>
    Effect.gen(function* () {
      const sameNumbers = generate(35, "A1", 5);
      assert.notStrictEqual(sameNumbers[0]?.imageId, first[0]?.imageId);
      const error = yield* Effect.flip(write(sameNumbers));
      assert.instanceOf(error, SimStoreFailed);
      assert.deepStrictEqual(yield* counts, { rows: 100, numbers: 100 });
    }),
  );

  it.effect("a batch that repeats a row within itself stores nothing", () =>
    Effect.gen(function* () {
      const [only] = generate(36, "B1", 1);
      if (only === undefined) throw new Error("one receipt");
      const error = yield* Effect.flip(write([only, only]));
      assert.instanceOf(error, SimStoreFailed);
      assert.deepStrictEqual(yield* counts, { rows: 100, numbers: 100 });
    }),
  );

  it.effect("REQ-155: the provider answers an extraction prompt from the stored fields, found by the image", () =>
    Effect.gen(function* () {
      for (const receipt of first.slice(0, 5)) {
        const prompt = identities.renderExtraction(
          { imageId: receipt.imageId, budgetLimit: 10_000 },
          { level: "student", instructions: "Extract.", examples: [] },
          [{ imageId: receipt.imageId, mediaType: "image/png", bytes: receipt.image }],
        );
        const response = yield* LanguageModel.generateObject({ prompt, schema: ExtractionProposal });
        expect(response.value).toEqual(receipt.fields);
      }
    }).pipe(Effect.provide(provider)),
  );

  it.effect("REQ-155: the provider answers a decision prompt from the stored decision, keyed by the last number", () =>
    Effect.gen(function* () {
      const [real, exampleA, exampleB] = first;
      if (real === undefined || exampleA === undefined || exampleB === undefined) throw new Error("three receipts");
      const example = (receipt: SyntheticReceipt) => ({
        input: decisionInput(receipt),
        proposal: Schema.decodeUnknownSync(DecisionProposal)(receipt.row.answers[stepNames.decide]?.wrong),
      });
      const prompt = identities.renderDecision(decisionInput(real), {
        level: "student",
        instructions: "Decide.",
        examples: [example(exampleA), example(exampleB)],
      });
      const response = yield* LanguageModel.generateObject({ prompt, schema: DecisionProposal });
      expect(response.value).toEqual(real.row.answers[stepNames.decide]?.right);
      expect(rules.reasonCheck({ fields: real.fields, policy: simPolicy, proposal: response.value }).passed).toBe(true);
    }).pipe(Effect.provide(provider)),
  );

  it.effect("REQ-155: the scoring model answers from the stored probabilities and category, found by the image", () =>
    Effect.gen(function* () {
      const receipt = first[7];
      if (receipt === undefined) throw new Error("a receipt");
      const { answers } = yield* DecisionModel.decide(ImageCheck, {
        input: { photo: { mediaType: "image/png", data: receipt.image } },
      });
      expect(answers.legible.probability).toBe(receipt.row.answers[decisionKeys.legible]?.right);
      expect(answers.amount.probability).toBe(receipt.row.answers[decisionKeys.amount]?.right);
      expect(answers.date.probability).toBe(receipt.row.answers[decisionKeys.date]?.right);
      expect(answers.category.label).toBe(receipt.row.answers[decisionKeys.category]?.right);
    }).pipe(Effect.provide(provider)),
  );

  it.effect("an image with no stored row fails with InvalidRequestError", () =>
    Effect.gen(function* () {
      const [unknown] = generate(99, "Z9", 1);
      if (unknown === undefined) throw new Error("one receipt");
      const prompt = identities.renderExtraction(
        { imageId: unknown.imageId, budgetLimit: 10_000 },
        { level: "student", instructions: "Extract.", examples: [] },
        [{ imageId: unknown.imageId, mediaType: "image/png", bytes: unknown.image }],
      );
      const error = yield* Effect.flip(LanguageModel.generateObject({ prompt, schema: ExtractionProposal }));
      assert.isTrue(AiError.isAiError(error));
      assert.strictEqual(error.reason._tag, "InvalidRequestError");
    }).pipe(Effect.provide(provider)),
  );
  // After the tests that assert exactly 100 rows.
  it.effect("a write of more rows than one chunk fails whole when its last chunk repeats a row", () =>
    Effect.gen(function* () {
      const many = smallRows("D1", WRITE_CHUNK_ROWS * 2 + 500);
      const repeated = first[0];
      if (repeated === undefined) throw new Error("a receipt");
      const error = yield* Effect.flip(writeRows([...many, repeated.row]));
      assert.instanceOf(error, SimStoreFailed);
      assert.deepStrictEqual(yield* counts, { rows: 100, numbers: 100 });
    }),
  );

  it.effect("a write of more rows than one chunk stores every row", () =>
    Effect.gen(function* () {
      const many = smallRows("C1", WRITE_CHUNK_ROWS * 2 + 500);
      yield* writeRows(many);
      const total = 100 + many.length;
      assert.deepStrictEqual(yield* counts, { rows: total, numbers: total });
    }),
  );

  // Last: it adds a row the count assertions above do not expect.
  it.effect("a stored row that does not decode reaches the provider as a retryable InternalProviderError", () =>
    Effect.gen(function* () {
      const [broken] = generate(77, "Y7", 1);
      if (broken === undefined) throw new Error("one receipt");
      const db = yield* Db;
      yield* db.insert(simRightAnswers).values({
        id: "01938f5e-0000-7000-8000-0000000000ff",
        imageId: broken.imageId,
        kind: broken.row.kind,
        answer: {},
      });
      const prompt = identities.renderExtraction(
        { imageId: broken.imageId, budgetLimit: 10_000 },
        { level: "student", instructions: "Extract.", examples: [] },
        [{ imageId: broken.imageId, mediaType: "image/png", bytes: broken.image }],
      );
      const error = yield* Effect.flip(LanguageModel.generateObject({ prompt, schema: ExtractionProposal }));
      assert.isTrue(AiError.isAiError(error));
      assert.strictEqual(error.reason._tag, "InternalProviderError");
      assert.isTrue(error.isRetryable);
    }).pipe(Effect.provide(provider)),
  );
});
