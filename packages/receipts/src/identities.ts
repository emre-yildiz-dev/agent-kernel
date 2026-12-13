/**
 * The extractor and the decider (story 77, AD-6, AD-12, AD-23): their recorded inputs, their proposals and their
 * prompt functions. `pack.ts` spreads `identitySchemas` into the pack's Schemas and `identities` into the pack.
 *
 * Each input is what the record holds for the run: ids, content and the run's budget limit in micro-USD, never image
 * bytes and never spend (INV-8). The prompt functions are pure: instructions and examples come from the bundle only,
 * and they add no prose of their own (REQ-064). They render the input's content as JSON in a fixed key order and
 * never render the budget limit. Only the extraction prompt carries the item's images, as file parts (AD-22); the
 * decider reads the verified fields, never the image (REQ-062). At the teacher level neither renders examples
 * (REQ-065).
 */
import type { JobId } from "@kernel/domain/ids";
import { ImageId, PolicyVersionId, PrecedentId } from "@kernel/domain/ids";
import { NonNegativeInt, Probability } from "@kernel/domain/numbers";
import type { PromptBundle, PromptImage } from "@kernel/domain/pack";
import { Precedent } from "@kernel/domain/proposals";
import { Schema } from "effect";
import type * as Prompt from "effect/ai/Prompt";
import { Amount } from "./amount.js";
import { ReceiptFields, type ReceiptItemRecord } from "./fields.js";
import { ClauseId, Policy } from "./policy.js";

/** What an extractor run is handed: the id of the receipt's image and its budget limit. The bytes reach the prompt
 * through `images`, never through the input. */
export const ExtractionInput = Schema.Struct({ imageId: ImageId, budgetLimit: NonNegativeInt });
export type ExtractionInput = typeof ExtractionInput.Type;

/** What a decider run is handed: the verified fields, the policy version, its pinned precedents and its budget limit. */
export const DecisionInput = Schema.Struct({
  fields: ReceiptFields,
  policyVersionId: PolicyVersionId,
  policy: Policy,
  precedents: Schema.Array(Schema.Struct({ precedentId: PrecedentId, precedent: Precedent })),
  budgetLimit: NonNegativeInt,
});
export type DecisionInput = typeof DecisionInput.Type;

/** The extractor's proposal: the receipt's fields. Decode it with `strict` from `@kernel/domain/decode`. */
export const ExtractionProposal = ReceiptFields.annotate({ identifier: "ReceiptFields" });
export type ExtractionProposal = typeof ExtractionProposal.Type;

/**
 * The decider's proposal: the outcome with its reason and confidence, the clause it cites and the amount it states
 * (the reason check reads both), and maybe a ruling on an unclear rule. Decode it with `strict`. The ruling is a
 * closed but unrefined shape: a broken one (an empty ruling) does not refuse the decision; the walk's
 * `propose-precedent` step checks it against `Precedent` and drops it (REQ-213).
 */
export const DecisionProposal = Schema.Struct({
  outcome: Schema.Literals(["accept", "reject"]),
  reason: Schema.NonEmptyString,
  confidence: Probability,
  clause: ClauseId,
  amount: Amount,
  precedent: Schema.optionalKey(Schema.Struct({ policyRef: Schema.String, ruling: Schema.String })),
}).annotate({ identifier: "ReceiptDecision" });
export type DecisionProposal = typeof DecisionProposal.Type;

/** The extractor reads the image and proposes the fields. */
const extraction = { name: "extractor", input: ExtractionInput, proposal: ExtractionProposal } as const;

/** The decider reads the fields, the policy and the precedents, and proposes accept or reject. */
const decision = { name: "decider", input: DecisionInput, proposal: DecisionProposal } as const;

/** The pack's two identities' Schemas, spread into its Schemas by `pack.ts`. */
export const identitySchemas = { extraction, decision } as const;

/** The fields' content, in a fixed key order. An optional key the fields leave out is left out here too. */
const fieldsContent = (fields: ReceiptFields) => ({
  ...(fields.receiptNumber === undefined ? {} : { receiptNumber: fields.receiptNumber }),
  merchant: {
    name: fields.merchant.name,
    ...(fields.merchant.taxNumber === undefined ? {} : { taxNumber: fields.merchant.taxNumber }),
    merchantClass: fields.merchant.merchantClass,
  },
  date: fields.date,
  amount: { minorUnits: fields.amount.minorUnits, currency: fields.amount.currency },
});

/** The policy's content, in a fixed key order; the class map sorted by key. */
const policyContent = (policy: Policy) => ({
  currency: policy.currency,
  clauses: policy.clauses.map((clause) => ({ id: clause.id, title: clause.title, text: clause.text })),
  classes: Object.fromEntries(Object.entries(policy.classes).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
  bands: policy.bands.map((band) =>
    band.upTo === undefined ? { id: band.id, label: band.label } : { id: band.id, label: band.label, upTo: band.upTo },
  ),
});

/** The extractor input's content: the image id. Never the budget limit. */
const showExtraction = (input: ExtractionInput): string => JSON.stringify({ imageId: input.imageId });

/** The decider input's content: the fields, the policy and the precedents. Never the budget limit. */
const showDecision = (input: DecisionInput): string =>
  JSON.stringify({
    fields: fieldsContent(input.fields),
    policy: policyContent(input.policy),
    precedents: input.precedents.map((p) => ({
      precedentId: p.precedentId,
      precedent: { policyRef: p.precedent.policyRef, ruling: p.precedent.ruling },
    })),
  });

/** Each example as a user message and an assistant message; none at the teacher level (REQ-065). Text only. */
const exampleTurns = <I, O>(
  bundle: PromptBundle<I, O>,
  show: (input: I) => string,
): ReadonlyArray<Prompt.MessageEncoded> =>
  bundle.level === "teacher"
    ? []
    : bundle.examples.flatMap(
        (example): ReadonlyArray<Prompt.MessageEncoded> => [
          { role: "user", content: show(example.input) },
          { role: "assistant", content: JSON.stringify(example.proposal) },
        ],
      );

/** The pack's two identities' members, spread into the pack by `pack.ts`. */
export const identities = {
  /** The extractor's input: the recorded item's image id and the budget limit. The job id is not content. */
  extractionInput: ({
    item,
    budgetLimit,
  }: {
    readonly jobId: JobId;
    readonly item: ReceiptItemRecord;
    readonly budgetLimit: number;
  }): ExtractionInput => ({ imageId: item.imageId, budgetLimit }),
  /** The decider's input: the fields, the policy version and the given precedents, unchanged, with the limit. */
  decisionInput: ({
    fields,
    policyVersionId,
    policy,
    precedents,
    budgetLimit,
  }: {
    readonly jobId: JobId;
    readonly fields: ReceiptFields;
    readonly policyVersionId: PolicyVersionId;
    readonly policy: Policy;
    readonly precedents: ReadonlyArray<{ readonly precedentId: PrecedentId; readonly precedent: Precedent }>;
    readonly budgetLimit: number;
  }): DecisionInput => ({ fields, policyVersionId, policy, precedents, budgetLimit }),
  /**
   * The extraction prompt: the bundle's instructions, the examples unless the level is teacher, then the input's
   * content with the item's images as file parts.
   */
  renderExtraction: (
    input: ExtractionInput,
    bundle: PromptBundle<ExtractionInput, ExtractionProposal>,
    images: ReadonlyArray<PromptImage>,
  ): ReadonlyArray<Prompt.MessageEncoded> => [
    { role: "system", content: bundle.instructions },
    ...exampleTurns(bundle, showExtraction),
    {
      role: "user",
      content: [
        { type: "text", text: showExtraction(input) },
        ...images.map((image) => ({ type: "file" as const, mediaType: image.mediaType, data: image.bytes })),
      ],
    },
  ],
  /** The decision prompt: the bundle's instructions, the examples unless the level is teacher, then the input's content. */
  renderDecision: (
    input: DecisionInput,
    bundle: PromptBundle<DecisionInput, DecisionProposal>,
  ): ReadonlyArray<Prompt.MessageEncoded> => [
    { role: "system", content: bundle.instructions },
    ...exampleTurns(bundle, showDecision),
    { role: "user", content: showDecision(input) },
  ],
} as const;
