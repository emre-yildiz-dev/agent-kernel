/**
 * The extractor and the decider (story 77): their recorded inputs hold ids, content and the budget limit, never bytes
 * or spend, and their prompt functions render bundle text and the input's content only. Decode results are read by
 * their tag: this package imports `Schema` only from effect.
 */
import { describe, expect, it } from "@effect/vitest";
import { strict } from "@kernel/domain/decode";
import { ImageId, JobId, PolicyVersionId, PrecedentId } from "@kernel/domain/ids";
import type { PromptBundle, PromptImage } from "@kernel/domain/pack";
import { Schema } from "effect";
import { Prompt } from "effect/ai";
import { fixturePolicy } from "../src/defaults.js";
import type { ReceiptFields } from "../src/fields.js";
import {
  type DecisionInput,
  type DecisionProposal,
  type ExtractionInput,
  type ExtractionProposal,
  identities,
  identitySchemas,
} from "../src/identities.js";
import { receiptPack } from "../src/pack.js";

const UUID7 = "01890a5d-ac96-774b-bcce-b302099a8057";
const UUID7_B = "01890a5d-ac96-774b-bcce-b302099a8058";
const SHA256 = "ab".repeat(32);
const SHA256_B = "cd".repeat(32);
/** A budget limit no rendered content contains. */
const LIMIT = 7_654_321;

const decodes = (schema: Schema.ConstraintDecoder<unknown>, input: unknown): boolean =>
  Schema.decodeUnknownExit(schema, strict)(input)._tag === "Success";

const jobId = Schema.decodeUnknownSync(JobId)(UUID7);
const imageId = Schema.decodeUnknownSync(ImageId)(SHA256);
const policyVersionId = Schema.decodeUnknownSync(PolicyVersionId)(UUID7);
const precedentId = Schema.decodeUnknownSync(PrecedentId)(UUID7_B);

const fields: ReceiptFields = {
  receiptNumber: "0042",
  merchant: { name: "Otopark A.Ş.", taxNumber: "1234567890", merchantClass: "parking" },
  date: "2026-12-11",
  amount: { minorUnits: 15_000, currency: "TRY" },
};
const precedent = { policyRef: "4.4", ruling: "A parking fee without a plate number is still parking." };

const extractionInput = identities.extractionInput({ jobId, item: { imageId }, budgetLimit: LIMIT });
const decisionInput = identities.decisionInput({
  jobId,
  fields,
  policyVersionId,
  policy: fixturePolicy,
  precedents: [{ precedentId, precedent }],
  budgetLimit: LIMIT,
});

const ruling: DecisionProposal = {
  outcome: "accept",
  reason: "A parking fee, covered by clause 4.4.",
  confidence: 0.9,
  clause: "4.4",
  amount: fields.amount,
};
const image: PromptImage = { imageId, mediaType: "image/jpeg", bytes: new Uint8Array([0xff, 0xd8, 0xff]) };

const extractionBundle = (
  level: "student" | "teacher",
  instructions: string,
  exampleImage: string,
  exampleNumber: string,
): PromptBundle<ExtractionInput, ExtractionProposal> => ({
  level,
  instructions,
  examples: [
    {
      input: { imageId: Schema.decodeUnknownSync(ImageId)(exampleImage), budgetLimit: LIMIT },
      proposal: { ...fields, receiptNumber: exampleNumber },
    },
  ],
});

const decisionBundle = (
  level: "student" | "teacher",
  instructions: string,
  exampleNumber: string,
  exampleReason: string,
): PromptBundle<DecisionInput, DecisionProposal> => ({
  level,
  instructions,
  examples: [
    {
      input: { ...decisionInput, fields: { ...fields, receiptNumber: exampleNumber }, precedents: [] },
      proposal: { ...ruling, reason: exampleReason },
    },
  ],
});

type Ast = Schema.Top["ast"];

/** Every property name in a Schema's AST: fields, members, elements, type parameters, encodings. */
const keysOf = (ast: Ast, seen: Set<Ast> = new Set()): ReadonlyArray<string> => {
  if (seen.has(ast)) return [];
  seen.add(ast);
  const inEncoding = (ast.encoding ?? []).flatMap((link) => keysOf(link.to, seen));
  switch (ast._tag) {
    case "Declaration":
      return [...ast.typeParameters.flatMap((p) => keysOf(p, seen)), ...inEncoding];
    case "Objects":
      return [
        ...ast.propertySignatures.flatMap((p) => [String(p.name), ...keysOf(p.type, seen)]),
        ...ast.indexSignatures.flatMap((i) => [...keysOf(i.parameter, seen), ...keysOf(i.type, seen)]),
        ...inEncoding,
      ];
    case "Union":
      return [...ast.types.flatMap((m) => keysOf(m, seen)), ...inEncoding];
    case "Arrays":
      return [...[...ast.elements, ...ast.rest].flatMap((e) => keysOf(e, seen)), ...inEncoding];
    case "Suspend":
      return [...keysOf(ast.thunk(), seen), ...inEncoding];
    default:
      return inEncoding;
  }
};

/** Whether a Schema's AST holds `Uint8Array` anywhere: fields, index signatures, members, elements, type parameters. */
const holdsBytes = (ast: Ast, seen: Set<Ast> = new Set()): boolean => {
  if (seen.has(ast)) return false;
  seen.add(ast);
  const annotations = ast.annotations as { readonly expected?: unknown } | undefined;
  const inEncoding = (ast.encoding ?? []).some((link) => holdsBytes(link.to, seen));
  switch (ast._tag) {
    case "Declaration":
      return (
        ast === Schema.Uint8Array.ast ||
        annotations?.expected === "Uint8Array" ||
        ast.typeParameters.some((p) => holdsBytes(p, seen)) ||
        inEncoding
      );
    case "Objects":
      return (
        ast.propertySignatures.some((p) => holdsBytes(p.type, seen)) ||
        ast.indexSignatures.some((i) => holdsBytes(i.parameter, seen) || holdsBytes(i.type, seen)) ||
        inEncoding
      );
    case "Union":
      return ast.types.some((m) => holdsBytes(m, seen)) || inEncoding;
    case "Arrays":
      return [...ast.elements, ...ast.rest].some((e) => holdsBytes(e, seen)) || inEncoding;
    case "Suspend":
      return holdsBytes(ast.thunk(), seen) || inEncoding;
    default:
      return inEncoding;
  }
};

/** A rendered prompt's messages as plain values, so tests can read roles and parts. */
type Message = { readonly role: string; readonly content: string | ReadonlyArray<Record<string, unknown>> };
const messages = (prompt: Prompt.RawInput): ReadonlyArray<Message> => [...(prompt as Iterable<Message>)];

/** The text of the last user message: the input's rendered content. */
const lastText = (prompt: Prompt.RawInput): string => {
  const last = messages(prompt).at(-1);
  if (last === undefined) throw new Error("empty prompt");
  if (typeof last.content === "string") return last.content;
  const [first] = last.content;
  return String(first?.text);
};

describe("the identities keep their names, identifiers and pack wiring", () => {
  it("names the extractor and the decider, and the pack spreads both", () => {
    expect(identitySchemas.extraction.name).toBe("extractor");
    expect(identitySchemas.decision.name).toBe("decider");
    expect(receiptPack.schemas.extraction).toBe(identitySchemas.extraction);
    expect(receiptPack.schemas.decision).toBe(identitySchemas.decision);
    expect(receiptPack.renderDecision).toBe(identities.renderDecision);
  });

  it("decodes a decision proposal that cites a clause and states an amount, and refuses one without", () => {
    const proposal = identitySchemas.decision.proposal;
    expect(decodes(proposal, ruling)).toBe(true);
    expect(decodes(proposal, { ...ruling, precedent })).toBe(true);
    const { clause: _clause, ...noClause } = ruling;
    const { amount: _amount, ...noAmount } = ruling;
    expect(decodes(proposal, noClause)).toBe(false);
    expect(decodes(proposal, noAmount)).toBe(false);
    expect(decodes(proposal, { ...ruling, clause: "four" })).toBe(false);
    expect(decodes(proposal, { ...ruling, amount: { minorUnits: 1.5, currency: "TRY" } })).toBe(false);
  });
});

describe("rendering is pure (REQ-380)", () => {
  it("renders equal prompts twice, and Prompt.make accepts both", () => {
    const eb = extractionBundle("student", "Read.", SHA256_B, "0007");
    const db = decisionBundle("student", "Decide.", "0007", "Covered.");
    const extraction = identities.renderExtraction(extractionInput, eb, [image]);
    const decision = identities.renderDecision(decisionInput, db);
    expect(identities.renderExtraction(extractionInput, eb, [image])).toEqual(extraction);
    expect(identities.renderDecision(decisionInput, db)).toEqual(decision);
    expect(Prompt.make(extraction).content).toHaveLength(4);
    expect(Prompt.make(decision).content).toHaveLength(4);
  });
});

describe("the extractor's input is the image id and the limit (REQ-061)", () => {
  it("keeps the image id and the limit, and drops the job id", () => {
    expect(extractionInput).toEqual({ imageId, budgetLimit: LIMIT });
    expect(Object.keys(identitySchemas.extraction.input.fields)).toEqual(["imageId", "budgetLimit"]);
    expect(decodes(identitySchemas.extraction.input, extractionInput)).toBe(true);
  });

  it("refuses an input with policy text, a job id or bytes", () => {
    const input = identitySchemas.extraction.input;
    expect(decodes(input, { ...extractionInput, policy: fixturePolicy })).toBe(false);
    expect(decodes(input, { ...extractionInput, policy: "Clause 4.4: fuel and parking." })).toBe(false);
    expect(decodes(input, { ...extractionInput, jobId: UUID7 })).toBe(false);
    expect(decodes(input, { ...extractionInput, image: new Uint8Array([1]) })).toBe(false);
  });
});

describe("the decider's input holds no image (REQ-062)", () => {
  it("holds the fields, the policy version, the policy, the precedents and the limit", () => {
    expect(Object.keys(identitySchemas.decision.input.fields)).toEqual([
      "fields",
      "policyVersionId",
      "policy",
      "precedents",
      "budgetLimit",
    ]);
    expect(decisionInput).toEqual({
      fields,
      policyVersionId,
      policy: fixturePolicy,
      precedents: [{ precedentId, precedent }],
      budgetLimit: LIMIT,
    });
    expect(decodes(identitySchemas.decision.input, decisionInput)).toBe(true);
  });

  it("refuses an input with image bytes or an image id", () => {
    const input = identitySchemas.decision.input;
    expect(decodes(input, { ...decisionInput, image: new Uint8Array([1]) })).toBe(false);
    expect(decodes(input, { ...decisionInput, imageId: SHA256 })).toBe(false);
  });

  it("holds no Uint8Array and no imageId key in its AST", () => {
    const ast = identitySchemas.decision.input.ast;
    expect(holdsBytes(receiptPack.schemas.item.ast)).toBe(true);
    expect(holdsBytes(ast)).toBe(false);
    expect(keysOf(ast)).not.toContain("imageId");
    expect(holdsBytes(identitySchemas.extraction.input.ast)).toBe(false);
  });

  it("renders the decision prompt with no file part", () => {
    const prompt = identities.renderDecision(decisionInput, decisionBundle("student", "Decide.", "0007", "Covered."));
    for (const message of messages(prompt)) expect(typeof message.content).toBe("string");
    expect(JSON.stringify(prompt)).not.toContain('"file"');
  });

  it("attaches the images to the extraction prompt's last message only", () => {
    const prompt = messages(
      identities.renderExtraction(extractionInput, extractionBundle("student", "Read.", SHA256_B, "0007"), [image]),
    );
    for (const message of prompt.slice(0, -1)) expect(typeof message.content).toBe("string");
    expect(prompt.at(-1)).toEqual({
      role: "user",
      content: [
        { type: "text", text: JSON.stringify({ imageId }) },
        { type: "file", mediaType: "image/jpeg", data: image.bytes },
      ],
    });
  });
});

describe("each input holds the run's limit, never its spend (REQ-063)", () => {
  const inputs = [
    ["extractor", identitySchemas.extraction.input],
    ["decider", identitySchemas.decision.input],
  ] as const;

  it("finds the walk's keys (control)", () => {
    expect(keysOf(identitySchemas.decision.input.ast)).toEqual(
      expect.arrayContaining(["fields", "merchant", "minorUnits", "clauses", "upTo", "precedentId", "ruling"]),
    );
  });

  it("holds budgetLimit at the top level and no key that names spend anywhere", () => {
    for (const [name, schema] of inputs) {
      expect(Object.keys(schema.fields), name).toContain("budgetLimit");
      const spend = keysOf(schema.ast).filter((key) => /spend|cost|usage|token|microUsd/i.test(key));
      expect(spend, name).toEqual([]);
    }
  });

  it("never renders the budget limit", () => {
    const prompts = [
      identities.renderExtraction(extractionInput, extractionBundle("student", "Read.", SHA256_B, "0007"), [image]),
      identities.renderDecision(decisionInput, decisionBundle("student", "Decide.", "0007", "Covered.")),
    ];
    for (const prompt of prompts) {
      const text = JSON.stringify(prompt);
      expect(text).not.toContain(String(LIMIT));
      expect(text).not.toContain("budgetLimit");
    }
  });
});

describe("the prompt is bundle text and the input's content only (REQ-064)", () => {
  it("renders the decider's content in a fixed key order", () => {
    const [clause] = fixturePolicy.clauses;
    const text = lastText(identities.renderDecision(decisionInput, decisionBundle("teacher", "Decide.", "0007", "x")));
    const content = JSON.parse(text);
    expect(Object.keys(content)).toEqual(["fields", "policy", "precedents"]);
    expect(Object.keys(content.fields)).toEqual(["receiptNumber", "merchant", "date", "amount"]);
    expect(Object.keys(content.policy)).toEqual(["currency", "clauses", "classes", "bands"]);
    expect(content.policy.clauses[0]).toEqual(clause);
    expect(content.precedents).toEqual([{ precedentId, precedent }]);
    expect(text).not.toContain(policyVersionId);
  });

  it("renders the same content whatever order the input's keys were built in", () => {
    const reordered: DecisionInput = {
      budgetLimit: LIMIT,
      precedents: [{ precedent: { ruling: precedent.ruling, policyRef: precedent.policyRef }, precedentId }],
      policy: {
        bands: fixturePolicy.bands,
        classes: Object.fromEntries(Object.entries(fixturePolicy.classes).reverse()),
        clauses: fixturePolicy.clauses,
        currency: fixturePolicy.currency,
      },
      policyVersionId,
      fields: { amount: fields.amount, date: fields.date, merchant: fields.merchant, receiptNumber: "0042" },
    };
    const bundle = decisionBundle("teacher", "Decide.", "0007", "x");
    expect(identities.renderDecision(reordered, bundle)).toEqual(identities.renderDecision(decisionInput, bundle));
  });

  it("changes only in the bundle's text when the bundle changes (decider)", () => {
    const a = decisionBundle("student", "Decide under the policy.", "0007", "Covered by 4.4.");
    const b = decisionBundle("student", "Decide.", "0099", "Parking, 4.4.");
    const pa = messages(identities.renderDecision(decisionInput, a));
    const pb = messages(identities.renderDecision(decisionInput, b));
    const show = (input: DecisionInput) => lastText(identities.renderDecision(input, { ...a, level: "teacher" }));
    for (const [bundle, prompt] of [
      [a, pa],
      [b, pb],
    ] as const) {
      const [example] = bundle.examples;
      if (example === undefined) throw new Error("no example");
      expect(prompt).toEqual([
        { role: "system", content: bundle.instructions },
        { role: "user", content: show(example.input) },
        { role: "assistant", content: JSON.stringify(example.proposal) },
        { role: "user", content: show(decisionInput) },
      ]);
    }
    expect(pa.at(-1)).toEqual(pb.at(-1));
  });

  it("changes only in the bundle's text when the bundle changes (extractor)", () => {
    const a = extractionBundle("student", "Read the receipt.", SHA256_B, "0007");
    const b = extractionBundle("student", "Read.", "ef".repeat(32), "0099");
    const pa = messages(identities.renderExtraction(extractionInput, a, [image]));
    const pb = messages(identities.renderExtraction(extractionInput, b, [image]));
    for (const [bundle, prompt] of [
      [a, pa],
      [b, pb],
    ] as const) {
      const [example] = bundle.examples;
      if (example === undefined) throw new Error("no example");
      expect(prompt.slice(0, 3)).toEqual([
        { role: "system", content: bundle.instructions },
        { role: "user", content: JSON.stringify({ imageId: example.input.imageId }) },
        { role: "assistant", content: JSON.stringify(example.proposal) },
      ]);
    }
    expect(pa.at(-1)).toEqual(pb.at(-1));
  });
});

describe("a teacher-level run gets no examples (REQ-065)", () => {
  it("renders the system instructions and the input message only", () => {
    const decision = identities.renderDecision(decisionInput, decisionBundle("teacher", "Decide.", "0007", "Covered."));
    expect(messages(decision)).toEqual([
      { role: "system", content: "Decide." },
      { role: "user", content: lastText(decision) },
    ]);
    const extraction = messages(
      identities.renderExtraction(extractionInput, extractionBundle("teacher", "Read.", SHA256_B, "0007"), [image]),
    );
    expect(extraction).toHaveLength(2);
    expect(extraction[0]).toEqual({ role: "system", content: "Read." });
    expect(extraction[1]?.role).toBe("user");
  });
});
