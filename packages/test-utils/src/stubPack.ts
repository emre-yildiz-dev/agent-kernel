/**
 * A stub domain pack for kernel tests (story 12, REQ-370, AD-23 rule 6), with the bundle version, the policy version
 * and the model references a fixed Settings layer is handed. Neutral names: it stands for any use case. Its Schemas
 * and its counted error differ from the first pack's: the counted error here is a wrong refusal ("no" issued, "yes"
 * judged). Every function is pure and small enough for a test to drive: one trigger, two named checks in the reason check.
 */
import { BundleVersionId, ImageId, JobId, MemoryVersionId, PolicyVersionId, PrecedentId } from "@kernel/domain/ids";
import type { bundleDraftOf } from "@kernel/domain/messages/in/operatorChange";
import { NonNegativeInt, Probability } from "@kernel/domain/numbers";
import { makeDomainPack, type PromptBundle } from "@kernel/domain/pack";
import { Kind, type ModelReference } from "@kernel/domain/vocabulary";
import { DateTime, Schema } from "effect";

const Rule = Schema.Struct({ id: Schema.NonEmptyString, topic: Schema.NonEmptyString });

/** Turns a value into prompt text. */
const text = (value: unknown): string => JSON.stringify(value);

/** Example turns: none at the teacher level (REQ-065). */
const exampleTurns = <I, O>(bundle: PromptBundle<I, O>) =>
  bundle.level === "teacher"
    ? []
    : bundle.examples.flatMap((example) => [
        { role: "user" as const, content: text(example.input) },
        { role: "assistant" as const, content: text(example.proposal) },
      ]);

export const stubPack = makeDomainPack({
  name: "stub",
  workflow: "stub-job@1",
  outcomes: ["yes", "no"],
  countedError: { issued: "no", judged: "yes" },
  /** A duplicate or an unreadable image ends the job with a refusal by rule. */
  ruleOutcome: "no",
  triggers: ["over-limit"],
  checks: ["field-check", "rule-exists", "topic-matches"],
  schemas: {
    item: Schema.Struct({ title: Schema.NonEmptyString, image: Schema.Uint8Array }),
    itemRecord: Schema.Struct({ title: Schema.NonEmptyString, imageId: ImageId }),
    policy: Schema.Struct({ rules: Schema.NonEmptyArray(Rule) }),
    verdictForm: Schema.Struct({ note: Schema.String }),
    bundleValues: Schema.Struct({ limit: Schema.Int, threshold: Probability }),
    extraction: {
      name: "reader",
      input: Schema.Struct({ jobId: JobId, imageId: ImageId, budgetLimit: NonNegativeInt }),
      proposal: Schema.Struct({ topic: Schema.NonEmptyString, size: Schema.Int }).annotate({
        identifier: "StubReading",
      }),
    },
    decision: {
      name: "chooser",
      input: Schema.Struct({
        jobId: JobId,
        topic: Schema.NonEmptyString,
        size: Schema.Int,
        policyVersionId: PolicyVersionId,
        precedentIds: Schema.Array(PrecedentId),
        budgetLimit: NonNegativeInt,
      }),
      proposal: Schema.Struct({
        outcome: Schema.Literals(["yes", "no"]),
        ruleId: Schema.NonEmptyString,
        reason: Schema.NonEmptyString,
        confidence: Probability,
        precedent: Schema.optionalKey(Schema.Struct({ policyRef: Schema.String, ruling: Schema.String })),
      }).annotate({ identifier: "StubRuling" }),
    },
  },
  defaults: {
    instructions: {
      reader: "Read the topic and the size.",
      chooser: "Say yes or no, citing a rule.",
      analyst: "Plan one query from the catalogue, or interpret the rows, citing their ids.",
      distiller: "Merge the originals of one kind; cite every source id; keep every condition.",
    },
    bundleValues: { limit: 10, threshold: 0.9 },
    policy: { rules: [{ id: "r1", topic: "books" }] },
  },
  itemImages: (item) => [item.image],
  recordItem: (item, imageIds) => ({ title: item.title, imageId: imageIds[0] }),
  recordImages: (itemRecord) => [itemRecord.imageId],
  categories: ["plain", "special"],
  scoredValues: (fields) => [
    { field: "topic", text: fields.topic, statement: `The item's topic is ${fields.topic}, in any spelling.` },
    { field: "size", text: `${fields.size} units`, statement: `The item's size is ${fields.size} units, in any form.` },
  ],
  seenKey: (fields) => fields.topic,
  deriveKind: ({ fields, policy, category }) => {
    const rule = policy.rules.find((r) => r.topic === fields.topic);
    return rule === undefined
      ? { basis: { category } }
      : { kind: Kind.make(`${category}/${rule.id}`), basis: { category, rule: rule.id } };
  },
  /** A negative limit can serve under no policy. */
  bundleRefusal: ({ values }) => (values.limit < 0 ? "limit-negative" : undefined),
  fieldCheck: ({ scores, values }) => ({
    threshold: values.threshold,
    passed: scores.every((score) => score.probability >= values.threshold),
  }),
  reasonCheck: ({ fields, policy, proposal }) => {
    const rule = policy.rules.find((r) => r.id === proposal.ruleId);
    const checks = [
      { check: "rule-exists", passed: rule !== undefined },
      { check: "topic-matches", passed: rule?.topic === fields.topic },
    ];
    return { checks, passed: checks.every((c) => c.passed) };
  },
  fireTriggers: ({ fields, values }) => (fields.size > values.limit ? ["over-limit"] : []),
  extractionInput: ({ jobId, item, budgetLimit }) => ({ jobId, imageId: item.imageId, budgetLimit }),
  decisionInput: ({ jobId, fields, policyVersionId, precedents, budgetLimit }) => ({
    jobId,
    topic: fields.topic,
    size: fields.size,
    policyVersionId,
    precedentIds: precedents.map((p) => p.precedentId),
    budgetLimit,
  }),
  renderExtraction: (input, bundle, images) => [
    { role: "system", content: bundle.instructions },
    ...exampleTurns(bundle),
    {
      role: "user",
      content: [
        { type: "text", text: text(input) },
        ...images.map((image) => ({ type: "file" as const, mediaType: image.mediaType, data: image.bytes })),
      ],
    },
  ],
  renderDecision: (input, bundle) => [
    { role: "system", content: bundle.instructions },
    ...exampleTurns(bundle),
    { role: "user", content: text(input) },
  ],
});

/** The seeded bundle version a fixed Settings layer is handed. */
export const stubBundleVersion: {
  readonly bundleVersionId: BundleVersionId;
  readonly approvedAt: DateTime.Utc;
  readonly bundle: ReturnType<typeof bundleDraftOf<typeof stubPack>>["Type"];
} = {
  bundleVersionId: BundleVersionId.make("01937a00-0000-7000-8000-000000000001"),
  approvedAt: DateTime.makeUnsafe("2026-12-01T00:00:00Z"),
  bundle: {
    model: { provider: "scripted", modelId: "stub-student" },
    memoryVersionId: MemoryVersionId.make("01937a00-0000-7000-8000-000000000002"),
    instructions: stubPack.defaults.instructions,
    examples: [],
    values: stubPack.defaults.bundleValues,
  },
};

/** The policy version a fixed Settings layer is handed. */
export const stubPolicyVersion: {
  readonly policyVersionId: PolicyVersionId;
  readonly storedAt: DateTime.Utc;
  readonly policy: (typeof stubPack.schemas.policy)["Type"];
} = {
  policyVersionId: PolicyVersionId.make("01937a00-0000-7000-8000-000000000003"),
  storedAt: DateTime.makeUnsafe("2026-12-01T00:00:00Z"),
  policy: stubPack.defaults.policy,
};

/** The model references that are settings, on the scripted provider (test support, AD-10). */
export const stubModels: {
  readonly teacher: ModelReference;
  readonly scoring: ModelReference;
  readonly analyst: ModelReference;
} = {
  teacher: { provider: "scripted", modelId: "stub-teacher" },
  scoring: { provider: "scripted", modelId: "stub-scoring" },
  analyst: { provider: "scripted", modelId: "stub-analyst" },
};
