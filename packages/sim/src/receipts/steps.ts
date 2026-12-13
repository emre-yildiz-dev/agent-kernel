/**
 * The steps a synthetic receipt's right answers are stored under, and how the scripted provider reads a receipt
 * request (story 34). The structured outputs of the receipt pack map to the step names the error profiles use
 * (`extract`, `decide`); the scoring model's decisions are stored under their keys.
 *
 * The decision keys are asked of the walk's owner. Until the walk fixes its keys they live in `decisionKeys` only.
 */
import { DecisionProposal, ExtractionProposal } from "@kernel/receipts/identities";
import { SchemaAST } from "effect";
import { defaultReaders, type Readers } from "../scripted/rightAnswers.js";

/** The step names of the two runs, as the error profiles name them. */
export const stepNames = { extract: "extract", decide: "decide" } as const;

/** The scoring model's decision keys: three probabilities and one classify. */
export const decisionKeys = {
  legible: "legible",
  amount: "amount",
  date: "date",
  category: "category",
} as const;

const identifierOf = (ast: SchemaAST.AST): string => {
  const identifier = SchemaAST.resolveIdentifier(ast);
  if (identifier === undefined) throw new TypeError("a receipt proposal Schema has no identifier");
  return identifier;
};

/** A structured output's name (its Schema's identifier) to the step it answers. */
export const receiptSteps: Readonly<Record<string, string>> = {
  [identifierOf(ExtractionProposal.ast)]: stepNames.extract,
  [identifierOf(DecisionProposal.ast)]: stepNames.decide,
};

const RECEIPT_NUMBER = /"receiptNumber"\s*:\s*"((?:[^"\\]|\\.)+)"/g;

/**
 * The receipt number of a request without an image: the last `"receiptNumber"` in the text. A decision prompt renders
 * its examples before the real input, so the last match is the receipt being decided. A value that is not a valid JSON
 * string gives no key.
 */
export const lastReceiptNumber = (text: string): string | undefined => {
  let last: string | undefined;
  for (const match of text.matchAll(RECEIPT_NUMBER)) last = match[1];
  if (last === undefined) return undefined;
  try {
    return JSON.parse(`"${last}"`) as string;
  } catch {
    // An invalid escape such as `\q`: no key, so the provider refuses the request instead of dying.
    return undefined;
  }
};

/** The readers of the simulation's right answers. */
export const receiptReaders: Readers = { ...defaultReaders, key: lastReceiptNumber, steps: receiptSteps };
