/**
 * Stub domain packs for the domain tests. Neutral names only: they stand for any use case.
 */
import { Schema } from "effect";
import { ImageId, JobId, PolicyVersionId, PrecedentId } from "../../src/ids.js";
import { Probability } from "../../src/numbers.js";
import { makeDomainPack } from "../../src/pack.js";
import { Precedent } from "../../src/proposals.js";
import type { Kind } from "../../src/vocabulary.js";

const Outcome = Schema.Literals(["yes", "no"]);

/** A stub pack whose item is an image's bytes. */
export const testPack = makeDomainPack({
  name: "stub",
  workflow: "stub-job@1",
  outcomes: ["yes", "no"],
  countedError: { issued: "yes", judged: "no" },
  ruleOutcome: "no",
  triggers: ["over-limit"],
  checks: ["field-check", "reason-check"],
  schemas: {
    item: Schema.Struct({ image: Schema.Uint8Array }),
    itemRecord: Schema.Struct({ imageId: ImageId }),
    policy: Schema.Struct({ rules: Schema.NonEmptyArray(Schema.Struct({ id: Schema.NonEmptyString })) }),
    verdictForm: Schema.Struct({ kindSeen: Schema.NonEmptyString, note: Schema.NonEmptyString }),
    bundleValues: Schema.Struct({ limit: Schema.Int, threshold: Probability }),
    extraction: {
      name: "reader",
      input: Schema.Struct({ jobId: JobId, imageId: ImageId }),
      proposal: Schema.Struct({ title: Schema.NonEmptyString, count: Schema.Int }).annotate({ identifier: "Reading" }),
    },
    decision: {
      name: "chooser",
      input: Schema.Struct({
        jobId: JobId,
        title: Schema.NonEmptyString,
        policyVersionId: PolicyVersionId,
        precedentIds: Schema.Array(PrecedentId),
      }),
      proposal: Schema.Struct({
        outcome: Outcome,
        reason: Schema.NonEmptyString,
        confidence: Probability,
        precedent: Schema.optionalKey(Precedent),
      }).annotate({ identifier: "Ruling" }),
    },
  },
  defaults: {
    instructions: { reader: "Read the item.", chooser: "Rule on the item." },
    bundleValues: { limit: 100, threshold: 0.9 },
    policy: { rules: [{ id: "r1" }] },
  },
  itemImages: (item) => [item.image],
  recordItem: (_item, imageIds) => ({ imageId: imageIds[0] }),
  recordImages: (itemRecord) => [itemRecord.imageId],
  categories: ["plain"],
  scoredValues: (fields) => [
    { field: "title", text: fields.title, statement: `The item's title is ${fields.title}.` },
    { field: "count", text: String(fields.count), statement: `The item's count is ${fields.count}.` },
  ],
  seenKey: (fields) => fields.title,
  deriveKind: ({ category }) => ({ kind: category as Kind, basis: { category: "scoring model" } }),
  bundleRefusal: () => undefined,
  fieldCheck: ({ scores, values }) => ({
    threshold: values.threshold,
    passed: scores.every((score) => score.probability >= values.threshold),
  }),
  reasonCheck: ({ policy, proposal }) => {
    const passed = policy.rules.length > 0 && proposal.reason.length > 0;
    return { checks: [{ check: "reason-check", passed }], passed };
  },
  fireTriggers: ({ fields, values }) => (fields.count > values.limit ? ["over-limit"] : []),
  extractionInput: ({ jobId, item }) => ({ jobId, imageId: item.imageId }),
  decisionInput: ({ jobId, fields, policyVersionId, precedents }) => ({
    jobId,
    title: fields.title,
    policyVersionId,
    precedentIds: precedents.map((p) => p.precedentId),
  }),
  renderExtraction: (_input, bundle) => bundle.instructions,
  renderDecision: (_input, bundle) => bundle.instructions,
});

/** A second pack with different Schemas, for the interface check (REQ-364). */
export const otherPack = makeDomainPack({
  name: "other",
  workflow: "other-job@1",
  outcomes: ["grant", "deny", "defer"],
  countedError: { issued: "grant", judged: "deny" },
  ruleOutcome: "deny",
  triggers: [],
  checks: [],
  schemas: {
    item: Schema.Struct({ text: Schema.NonEmptyString }),
    itemRecord: Schema.Struct({ text: Schema.NonEmptyString }),
    policy: Schema.NonEmptyString,
    verdictForm: Schema.Struct({}),
    bundleValues: Schema.Struct({ ceiling: Schema.Int }),
    extraction: {
      name: "parser",
      input: Schema.Struct({ jobId: JobId, text: Schema.NonEmptyString }),
      proposal: Schema.Struct({ topic: Schema.NonEmptyString }).annotate({ identifier: "Parse" }),
    },
    decision: {
      name: "settler",
      input: Schema.Struct({ jobId: JobId, topic: Schema.NonEmptyString }),
      proposal: Schema.Struct({
        outcome: Schema.Literals(["grant", "deny", "defer"]),
        reason: Schema.NonEmptyString,
        confidence: Schema.Number,
      }).annotate({ identifier: "Settlement" }),
    },
  },
  defaults: {
    instructions: {},
    bundleValues: { ceiling: 3 },
    policy: "Grant small requests.",
  },
  itemImages: () => [],
  recordItem: (item) => ({ text: item.text }),
  recordImages: () => [],
  categories: ["any"],
  scoredValues: (fields) => [
    { field: "topic", text: fields.topic, statement: `The request's topic is ${fields.topic}.` },
  ],
  seenKey: () => undefined,
  deriveKind: () => ({ basis: {} }),
  bundleRefusal: () => undefined,
  fieldCheck: () => ({ threshold: 0, passed: true }),
  reasonCheck: () => ({ checks: [], passed: true }),
  fireTriggers: () => [],
  extractionInput: ({ jobId, item }) => ({ jobId, text: item.text }),
  decisionInput: ({ jobId, fields }) => ({ jobId, topic: fields.topic }),
  renderExtraction: (_input, bundle) => bundle.instructions,
  renderDecision: (_input, bundle) => bundle.instructions,
});
