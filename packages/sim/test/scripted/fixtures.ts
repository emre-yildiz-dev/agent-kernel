/**
 * Fixtures of the scripted provider's tests: a small right-answers table, its readers, and the calls the kernel would
 * make. Model ids appear here only (AD-10).
 */
import { createHash } from "node:crypto";
import { ImageId } from "@kernel/domain/ids";
import { Kind } from "@kernel/domain/vocabulary";
import { layer } from "@kernel/sim/scripted/provider";
import { defaultReaders, type Readers, type RightAnswerRow, RightAnswers } from "@kernel/sim/scripted/rightAnswers";
import { Layer, Schema } from "effect";
import { Decision, Prompt } from "effect/ai";

export const STRONG = "student";
export const WEAK_DINNER_EXTRACT = "student+meals/client-dinner/extract@100";
export const WEAK_DINNER_DECIDE = "student+meals/client-dinner/decide@100";

const sha256 = (bytes: Uint8Array) => ImageId.make(createHash("sha256").update(bytes).digest("hex"));

export const imageA = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
export const imageB = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 5, 6, 7, 8]);
export const imageC = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9, 9, 9, 9]);

/** The extractor's proposal in these tests. */
export const ReceiptFields = Schema.Struct({ amount: Schema.Int, currency: Schema.String }).annotate({
  identifier: "ReceiptFields",
});

/** The decider's proposal in these tests. */
export const ReceiptDecision = Schema.Struct({
  outcome: Schema.Literals(["accept", "reject"]),
  precedent: Schema.optionalKey(Schema.Struct({ policyRef: Schema.String, ruling: Schema.String })),
}).annotate({ identifier: "ReceiptDecision" });

const fieldsA = { amount: 1200, currency: "TRY" };
const fieldsB = { amount: 340, currency: "TRY" };
const wrongFields = { amount: 9999, currency: "TRY" };

export const precedentAnswer = {
  outcome: "reject",
  precedent: { policyRef: "clause-4.2", ruling: "A client dinner needs the client's name" },
};

export const rowA: RightAnswerRow = {
  receiptNumber: "R-0001",
  imageId: sha256(imageA),
  kind: Kind.make("meals"),
  subKind: "client-dinner",
  answers: {
    extract: { right: fieldsA, wrong: wrongFields },
    decide: { right: { outcome: "accept" }, wrong: { outcome: "reject" } },
    legible: { right: 0.97 },
    category: { right: "meals", wrong: "travel" },
  },
};

export const rowB: RightAnswerRow = {
  receiptNumber: "R-0002",
  imageId: sha256(imageB),
  kind: Kind.make("meals"),
  subKind: "team-lunch",
  answers: {
    extract: { right: fieldsB, wrong: wrongFields },
    decide: { right: { outcome: "accept" }, wrong: { outcome: "reject" } },
    legible: { right: 0.91 },
    category: { right: "meals", wrong: "travel" },
    missingUsage: { right: { outcome: "accept" } },
    noAnswer: { right: { outcome: "accept" } },
    transient: { right: { outcome: "accept" } },
    malformed: { right: { outcome: "accept" } },
    unclear: { right: { outcome: "accept" } },
    precedent: { right: { outcome: "accept" } },
  },
};

/** A row with one scripted case per step, and one plain step beside them. */
export const rowCases: RightAnswerRow = {
  receiptNumber: "R-0003",
  imageId: sha256(imageC),
  kind: Kind.make("meals"),
  subKind: "client-dinner",
  answers: {
    plain: { right: { outcome: "accept" }, wrong: { outcome: "reject" } },
    missingUsage: { right: { outcome: "accept" }, wrong: { outcome: "reject" } },
    noAnswer: { right: { outcome: "accept" } },
    transient: { right: { outcome: "accept" }, wrong: { outcome: "reject" } },
    malformed: { right: { outcome: "accept" } },
    unclear: { right: { outcome: "accept" } },
    precedent: { right: { outcome: "accept" }, wrong: { outcome: "reject" } },
    legible: { right: 0.95 },
    legibleNoAnswer: { right: 0.95 },
    legibleMalformed: { right: 0.95 },
    legibleMissingUsage: { right: 0.95 },
  },
  cases: {
    missingUsage: { _tag: "MissingUsage" },
    noAnswer: { _tag: "NoAnswer" },
    transient: { _tag: "TransientError", failures: 2 },
    malformed: { _tag: "MalformedOutput" },
    unclear: { _tag: "UnclearClause", answer: precedentAnswer },
    precedent: { _tag: "PrecedentDependent", marker: "precedent clause-4.2", answer: precedentAnswer },
    legibleNoAnswer: { _tag: "NoAnswer" },
    legibleMalformed: { _tag: "MalformedOutput" },
    legibleMissingUsage: { _tag: "MissingUsage" },
  },
};

const KEY = /Receipt number: (\S+)|"receiptNumber":"([^"]+)"/;

/** The table's readers: the receipt number from a prompt or a scoring input, proposal names mapped to steps. */
export const readers: Readers = {
  ...defaultReaders,
  key: (text) => {
    const match = KEY.exec(text);
    return match?.[1] ?? match?.[2];
  },
  steps: { ReceiptFields: "extract", ReceiptDecision: "decide" },
};

export const table = () => RightAnswers.inMemory([rowA, rowB, rowCases], readers);

/** The scripted services for a model id over a fresh table. */
export const scripted = (modelId: string) => layer(modelId).pipe(Layer.provide(table()));

/** An extraction prompt: the image only, as a file part with its media type. */
export const imagePrompt = (image: Uint8Array) =>
  Prompt.make([
    Prompt.systemMessage({ content: "Extract the receipt's fields." }),
    Prompt.userMessage({ content: [Prompt.filePart({ mediaType: "image/jpeg", data: image })] }),
  ]);

/** A text prompt holding a receipt number, as the decider's prompt does. */
export const keyPrompt = (receiptNumber: string, extra = "") =>
  Prompt.make([
    Prompt.systemMessage({ content: "Decide the receipt under the policy." }),
    Prompt.userMessage({
      content: [Prompt.textPart({ text: `Receipt number: ${receiptNumber}\nAmount: 1200 TRY${extra}` })],
    }),
  ]);

/** The scoring model's check of an image: legible, and its category. */
export const ImageCheck = Decision.make({
  input: Schema.Struct({ photo: Decision.Image }),
  decisions: {
    legible: Decision.probability({ instructions: "`photo` is a legible receipt" }),
    category: Decision.classify({
      instructions: "The category of the receipt in `photo`",
      criteria: { meals: "Food and drink", travel: "Transport and lodging" },
    }),
  },
});

/** A scoring call without an image: the receipt number in the input. */
export const keyedCheck = <const K extends string>(keys: ReadonlyArray<K>) =>
  Decision.make({
    input: Schema.Struct({ receiptNumber: Schema.String }),
    decisions: Object.fromEntries(
      keys.map((key) => [key, Decision.probability({ instructions: `Decision ${key}` })]),
    ) as Record<K, Decision.Probability>,
  });
