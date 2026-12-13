import { describe, expect, expectTypeOf, it } from "@effect/vitest";
import { Schema, type SchemaAST } from "effect";
import {
  eventOf,
  eventsOf,
  ModelCallFailed,
  ModelCallMetered,
  ModelCallStarted,
  runEndedOf,
  runStartedOf,
} from "../src/events/index.js";
import { JobId, MemoryVersionId, PrecedentId } from "../src/ids.js";
import { jobOf } from "../src/messages/in/index.js";
import { NonNegativeInt } from "../src/numbers.js";
import { makeDomainPack } from "../src/pack.js";
import type {
  DistillerInput,
  DistillerProposal,
  Interpretation,
  InterpretingInput,
  PlanningInput,
} from "../src/proposals.js";
import type { PlannedQuery } from "../src/query.js";
import { Kind } from "../src/vocabulary.js";
import { otherPack, testPack } from "./fixtures/testPack.js";
import { decode, decodes, SHA256, UUID7, UUID7_B } from "./helpers.js";

const events = eventsOf(testPack);
type EventSchema = (typeof events)[number];
/** A run event is a union with one member per identity; every other event is one tagged struct. */
type Member = {
  readonly fields: { readonly _tag: { readonly schema: { readonly literal: string } } } & {
    readonly [key: string]: { readonly ast: SchemaAST.AST };
  };
};
const membersOf = (schema: EventSchema): ReadonlyArray<Member> => ("members" in schema ? schema.members : [schema]);
const tagOf = (schema: EventSchema): string => membersOf(schema)[0].fields._tag.schema.literal;

/** The events of the architecture's walk table (`ModelCall*` is the three call events). */
const WALK_TABLE = [
  "JobReceived",
  "DuplicateChecked",
  "ModelCallStarted",
  "ModelCallMetered",
  "ModelCallFailed",
  "IntakeChecked",
  "DecisionIssued",
  "RunStarted",
  "RunEnded",
  "FieldChecked",
  "KindDerived",
  "PassedUp",
  "HandedOff",
  "LevelChosen",
  "ReasonChecked",
  "PrecedentProposed",
  "QueueDrawn",
  "VerdictReceived",
  "DecisionReversed",
  "KindDemoted",
];

const extractionInput = { jobId: UUID7, imageId: SHA256 };
const distillerInput = { kind: "meals", memoryVersionId: UUID7, precedentIds: [UUID7_B], budgetLimit: 40_000 };
const decisionInput = { jobId: UUID7, title: "Taxi", policyVersionId: UUID7, precedentIds: [UUID7_B] };
const ruling = {
  outcome: "yes",
  reason: "Within the limit.",
  confidence: 0.8,
  precedent: { policyRef: "r1", ruling: "Taxi counts." },
};
const runStarted: Record<string, unknown> = {
  _tag: "RunStarted",
  runId: UUID7,
  subject: { _tag: "Job", jobId: UUID7 },
  step: "decide/student",
  identity: "chooser",
  level: "student",
  purpose: "live",
  bundleVersionId: UUID7,
  input: decisionInput,
};
const runEnded: Record<string, unknown> = {
  _tag: "RunEnded",
  runId: UUID7,
  identity: "chooser",
  level: "student",
  purpose: "live",
  ending: { _tag: "Proposed", proposal: ruling },
};
const callStarted: Record<string, unknown> = {
  _tag: "ModelCallStarted",
  callId: UUID7,
  subject: { _tag: "Job", jobId: UUID7 },
  runId: UUID7,
  step: "intake",
  purpose: "live",
  model: { provider: "typesafe", modelId: "scorer-1" },
  scoring: true,
};
const query = { _tag: "jobs", filters: { fromDay: 1 }, aggregate: { _tag: "Count" }, rowCap: 50 };
const bundle = {
  model: { provider: "bedrock", modelId: "student-1" },
  memoryVersionId: UUID7,
  instructions: { reader: "Read." },
  examples: [],
  values: { limit: 100, threshold: 0.9 },
};

/** One valid sample per event, keyed by tag. */
const samples: Record<string, Record<string, unknown>> = {
  RunStarted: runStarted,
  RunEnded: runEnded,
  ModelCallStarted: callStarted,
  ModelCallMetered: {
    _tag: "ModelCallMetered",
    callId: UUID7,
    inputTokens: { value: 1200, label: "reported", source: "provider" },
    outputTokens: { value: 80, label: "reported", source: "provider" },
    cost: { microUsd: 4200, label: "converted", priceListVersionId: UUID7 },
    providerReported: true,
    purpose: "live",
  },
  ModelCallFailed: { _tag: "ModelCallFailed", callId: UUID7, purpose: "shadow", failure: "daily-cap" },
  JobReceived: {
    _tag: "JobReceived",
    jobId: UUID7,
    item: { imageId: SHA256 },
    submitter: UUID7,
    policyVersionId: UUID7,
  },
  DuplicateChecked: { _tag: "DuplicateChecked", jobId: UUID7, duplicateOf: UUID7_B },
  IntakeChecked: { _tag: "IntakeChecked", jobId: UUID7, probability: 0.93, threshold: 0.8, passed: true },
  FieldChecked: {
    _tag: "FieldChecked",
    jobId: UUID7,
    runId: UUID7,
    level: "student",
    scores: [{ field: "count", probability: 0.95 }],
    threshold: 0.9,
    passed: true,
  },
  KindDerived: { _tag: "KindDerived", jobId: UUID7, kind: "travel/small", basis: { size: "rule" } },
  PassedUp: {
    _tag: "PassedUp",
    jobId: UUID7,
    step: "field-check/student",
    trigger: { _tag: "CheckFailed", check: "field-check" },
  },
  LevelChosen: {
    _tag: "LevelChosen",
    jobId: UUID7,
    level: "teacher",
    earned: false,
    triggers: ["over-limit"],
    shadow: true,
    bundleVersionId: UUID7,
  },
  ReasonChecked: {
    _tag: "ReasonChecked",
    jobId: UUID7,
    runId: UUID7,
    level: "teacher",
    checks: [{ check: "reason-check", passed: true }],
    passed: true,
  },
  DecisionIssued: {
    _tag: "DecisionIssued",
    jobId: UUID7,
    outcome: "no",
    reason: "duplicate",
    provisional: true,
    by: { _tag: "Rule", rule: "duplicate" },
  },
  HandedOff: { _tag: "HandedOff", jobId: UUID7, trigger: { _tag: "Watchdog" } },
  OperatorChangeProposed: {
    _tag: "OperatorChangeProposed",
    changeId: UUID7,
    setting: "queueCapacity",
    value: 90,
    who: "bootstrap",
    why: "Seed.",
  },
  OperatorChangeConfirmed: { _tag: "OperatorChangeConfirmed", changeId: UUID7, confirmer: UUID7_B, why: "Agreed." },
  OperatorChangeApplied: {
    _tag: "OperatorChangeApplied",
    changeId: UUID7,
    setting: "queueCapacity",
    value: [1, "a", null],
  },
  WorkingDayAdvanced: { _tag: "WorkingDayAdvanced", workingDay: 12, by: UUID7 },
  PolicyVersionStored: {
    _tag: "PolicyVersionStored",
    policyVersionId: UUID7,
    by: UUID7,
    policy: { rules: [{ id: "r1" }] },
  },
  QueueDrawn: {
    _tag: "QueueDrawn",
    workingDay: 3,
    items: [
      { jobId: UUID7, stratum: "golden" },
      { jobId: UUID7_B, stratum: "other-outcome" },
    ],
    excess: 0,
    inputs: {
      queueCapacity: 90,
      mixedInPercent: 25,
      burnIn: { steps: [{ untilJudged: 300, percent: 25 }], thenPercent: 5 },
      goldenSet: [{ jobId: UUID7, kind: "meals" }],
      kindsBeingEarned: ["meals"],
      earnedKinds: [],
      rates: [],
    },
    recordPosition: 41,
  },
  VerdictReceived: {
    _tag: "VerdictReceived",
    jobId: UUID7,
    judge: UUID7_B,
    verdict: "no",
    form: { kindSeen: "travel", note: "Over the limit." },
  },
  DecisionReversed: { _tag: "DecisionReversed", jobId: UUID7, issued: "yes", judged: "no" },
  BundleVersionPublished: { _tag: "BundleVersionPublished", bundleVersionId: UUID7, by: "bootstrap", bundle },
  PromotionSigned: {
    _tag: "PromotionSigned",
    promotionId: UUID7,
    bundleVersionId: UUID7,
    kinds: ["travel/small"],
    reviewId: UUID7,
    signer: UUID7_B,
  },
  DayClosed: { _tag: "DayClosed", workingDay: 3, attempt: 2 },
  KindDemoted: {
    _tag: "KindDemoted",
    kind: "travel/small",
    bundleVersionId: UUID7,
    windowDays: 10,
    countedErrors: 4,
    judged: 120,
  },
  KindOverridden: { _tag: "KindOverridden", kind: "travel/small", earned: true, by: UUID7, reason: "Restored." },
  PromotionRequested: { _tag: "PromotionRequested", promotionId: UUID7, bundleVersionId: UUID7, by: UUID7 },
  ReplayEnded: {
    _tag: "ReplayEnded",
    promotionId: UUID7,
    jobId: UUID7,
    bundleVersionId: UUID7,
    result: "would-pass-up",
  },
  GateComputed: {
    _tag: "GateComputed",
    promotionId: UUID7,
    missingResults: 0,
    kinds: [
      {
        kind: "travel/small",
        look: 437,
        countedErrors: 0,
        passed: true,
        notEnoughEvidence: false,
        misassignedGolden: 0,
      },
      { kind: "meals", countedErrors: 0, passed: false, notEnoughEvidence: true, misassignedGolden: 2 },
    ],
  },
  PromotionRefused: { _tag: "PromotionRefused", promotionId: UUID7, reason: "no-kind-passed" },
  PrecedentProposed: {
    _tag: "PrecedentProposed",
    proposalId: UUID7,
    jobId: UUID7,
    runId: UUID7,
    kind: "travel/small",
    precedent: { policyRef: "r1", ruling: "Taxi counts." },
  },
  ReviewRecorded: {
    _tag: "ReviewRecorded",
    reviewId: UUID7,
    subject: { _tag: "Precedent", proposalId: UUID7 },
    producer: { _tag: "Run", runId: UUID7 },
    reviewer: { _tag: "User", userId: UUID7_B },
    approve: true,
  },
  PrecedentCommitted: {
    _tag: "PrecedentCommitted",
    precedentId: UUID7,
    proposalId: UUID7,
    reviewId: UUID7,
    kind: "travel/small",
    memoryVersionId: UUID7,
  },
  DistillationStarted: { _tag: "DistillationStarted", distillationId: UUID7, kind: "meals", memoryVersionId: UUID7 },
  CitationChecked: {
    _tag: "CitationChecked",
    distillationId: UUID7,
    runId: UUID7,
    passed: true,
    candidateMemoryVersionId: UUID7_B,
  },
  DistillationReplayed: {
    _tag: "DistillationReplayed",
    distillationId: UUID7,
    candidateMemoryVersionId: UUID7_B,
    outcomeChanged: false,
    cases: 3,
    changedCases: 0,
  },
  MergeCommitted: {
    _tag: "MergeCommitted",
    distillationId: UUID7,
    memoryVersionId: UUID7_B,
    reviewId: UUID7,
    archivedPrecedentIds: [UUID7, UUID7_B],
  },
  DistillationAbandoned: { _tag: "DistillationAbandoned", distillationId: UUID7, trigger: "citation-failed" },
  QuestionReceived: {
    _tag: "QuestionReceived",
    questionId: UUID7,
    asker: UUID7_B,
    role: "employee",
    text: "How many?",
  },
  QuestionRefused: { _tag: "QuestionRefused", questionId: UUID7, refusal: "QuestionPastDailyLimit" },
  AnswerRecorded: {
    _tag: "AnswerRecorded",
    questionId: UUID7,
    query,
    rows: [
      { _tag: "jobs", rowId: "row-1", row: { jobId: UUID7 } },
      { _tag: "jobs", rowId: "row-2", row: { jobId: UUID7_B } },
    ],
    rowIds: ["row-1", "row-2"],
    figures: [{ name: "count", value: { value: 2, label: "counted" } }],
    interpretation: { text: "Two jobs, rows row-1 and row-2.", citedRowIds: ["row-1", "row-2"] },
  },
};

describe("events (REQ-020)", () => {
  it("holds every event of the walk table", () => {
    const tags = events.map(tagOf);
    for (const name of WALK_TABLE) expect(tags, name).toContain(name);
  });

  it("names each event once, in PascalCase", () => {
    const tags = events.map(tagOf);
    expect(new Set(tags).size).toBe(tags.length);
    for (const tag of tags) expect(tag, tag).toMatch(/^(?:[A-Z][a-z]+)+$/);
  });

  it("names each event in the past tense", () => {
    const irregular = new Set(["Drawn", "Chosen", "Overridden"]);
    for (const tag of events.map(tagOf)) {
      const words = tag.match(/[A-Z][a-z]+/g) ?? [];
      expect(
        words.some((word) => word.endsWith("ed") || irregular.has(word)),
        tag,
      ).toBe(true);
    }
  });

  it("has a sample for every event and no sample without an event", () => {
    expect(new Set(Object.keys(samples))).toEqual(new Set(events.map(tagOf)));
  });

  for (const schema of events) {
    const tag = tagOf(schema);
    it(`${tag}: decodes its sample unchanged and round-trips through JSON`, () => {
      const sample = samples[tag];
      const decoded = decode(schema, sample);
      expect(decoded).toEqual(sample);
      const json = Schema.toCodecJson(schema);
      const text = JSON.stringify(Schema.encodeUnknownSync(json)(decoded));
      expect(Schema.decodeUnknownSync(json)(JSON.parse(text))).toEqual(decoded);
    });

    it(`${tag}: refuses its sample with the tag changed and with any required field dropped`, () => {
      const sample = samples[tag];
      expect(decodes(schema, { ...sample, _tag: `${tag}Again` })).toBe(false);
      const fields: { readonly [key: string]: { readonly ast: SchemaAST.AST } } = membersOf(schema)[0].fields;
      const required = Object.keys(fields).filter(
        (key) => key !== "_tag" && fields[key].ast.context?.isOptional !== true,
      );
      expect(required.length, tag).toBeGreaterThan(0);
      for (const key of required) {
        const { [key]: _dropped, ...rest } = sample;
        expect(decodes(schema, rest), `${tag} without ${key}`).toBe(false);
      }
    });
  }

  it("decodes every sample through eventOf and refuses an unknown tag", () => {
    const any = eventOf(testPack);
    for (const sample of Object.values(samples)) expect(decode(any, sample)).toEqual(sample);
    expect(decodes(any, { _tag: "JobDeleted", jobId: UUID7 })).toBe(false);
  });
});

describe("runs in the record (REQ-021, REQ-365)", () => {
  const started = runStartedOf(testPack);
  const ended = runEndedOf(testPack);

  it("types identity, level, purpose, input and proposal", () => {
    expect(decode(started, runStarted)).toEqual(runStarted);
    expect(
      decode(started, { ...runStarted, step: "extract/student", identity: "reader", input: extractionInput }),
    ).toEqual({ ...runStarted, step: "extract/student", identity: "reader", input: extractionInput });
    expect(decode(ended, runEnded)).toEqual(runEnded);
    const reading = {
      ...runEnded,
      identity: "reader",
      ending: { _tag: "Proposed", proposal: { title: "Taxi", count: 1 } },
    };
    expect(decode(ended, reading)).toEqual(reading);
  });

  it("holds the shared identities' inputs and proposals", () => {
    const analyst = { ...runStarted, identity: "analyst", subject: { _tag: "Question", questionId: UUID7 } };
    for (const input of [
      { _tag: "Planning", questionId: UUID7, exports: ["jobs", "trace"], budgetLimit: 50_000 },
      {
        _tag: "Interpreting",
        questionId: UUID7,
        rowIds: ["row-1"],
        figures: [{ name: "jobs", value: { value: 1, label: "counted" } }],
        budgetLimit: 50_000,
      },
    ]) {
      expect(decode(started, { ...analyst, input })).toEqual({ ...analyst, input });
    }
    expect(decodes(started, { ...analyst, input: { questionId: UUID7, rowIds: ["row-1"] } })).toBe(false);
    // REQ-443: each shared identity's recorded input carries the run's budget limit.
    expect(decodes(started, { ...analyst, input: { _tag: "Planning", questionId: UUID7, exports: ["jobs"] } })).toBe(
      false,
    );
    const { budgetLimit: _limit, ...noLimit } = distillerInput;
    expect(decodes(started, { ...runStarted, identity: "distiller", input: noLimit })).toBe(false);
    const distiller = { ...runStarted, identity: "distiller", input: distillerInput };
    expect(decode(started, distiller)).toEqual(distiller);
    for (const [identity, proposal] of [
      ["analyst", query],
      ["analyst", { text: "Two.", citedRowIds: ["row-1"] }],
      ["distiller", { statements: [{ text: "Taxi counts.", sourceIds: [UUID7] }] }],
    ] as const) {
      const value = { ...runEnded, identity, ending: { _tag: "Proposed", proposal } };
      expect(decode(ended, value)).toEqual(value);
    }
  });

  it("reads input and proposal under the identity the event names", () => {
    // A pack input may hold every key of a shared input: it is read under the pack's identity.
    const wide = makeDomainPack({
      ...testPack,
      schemas: {
        ...testPack.schemas,
        decision: {
          ...testPack.schemas.decision,
          input: Schema.Struct({
            jobId: JobId,
            kind: Kind,
            memoryVersionId: MemoryVersionId,
            precedentIds: Schema.Array(PrecedentId),
            budgetLimit: NonNegativeInt,
          }),
        },
      },
      // The decision input changed, so the functions that build and render it change with it.
      decisionInput: ({ jobId, precedents, budgetLimit }) => ({
        jobId,
        kind: Kind.make("taxi"),
        memoryVersionId: MemoryVersionId.make(UUID7),
        precedentIds: precedents.map((p) => p.precedentId),
        budgetLimit,
      }),
      renderDecision: (_input, bundle) => bundle.instructions,
    });
    const wideInput = { jobId: UUID7, ...distillerInput };
    const wideStarted = { ...runStarted, input: wideInput };
    expect(decode(runStartedOf(wide), wideStarted)).toEqual(wideStarted);
    // An identity with another identity's input or proposal is refused.
    expect(decodes(started, { ...runStarted, identity: "distiller", input: extractionInput })).toBe(false);
    expect(decodes(started, { ...runStarted, identity: "reader", input: decisionInput })).toBe(false);
    expect(decodes(started, { ...runStarted, identity: "analyst", input: distillerInput })).toBe(false);
    expect(decodes(ended, { ...runEnded, identity: "reader" })).toBe(false);
    expect(decodes(ended, { ...runEnded, identity: "distiller" })).toBe(false);
    expect(decodes(ended, { ...runEnded, identity: "analyst" })).toBe(false);
    // An identity the pack does not declare is refused.
    expect(decodes(started, { ...runStarted, identity: "settler" })).toBe(false);
  });

  it("narrows input and proposal by identity (type level)", () => {
    type Started = ReturnType<typeof runStartedOf<typeof testPack>>["Type"];
    type Ended = ReturnType<typeof runEndedOf<typeof testPack>>["Type"];
    type ProposalOf<I extends Ended["identity"]> = Extract<
      Extract<Ended, { identity: I }>["ending"],
      { _tag: "Proposed" }
    >["proposal"];
    expectTypeOf<Started["identity"]>().toEqualTypeOf<"reader" | "chooser" | "distiller" | "analyst">();
    expectTypeOf<Extract<Started, { identity: "reader" }>["input"]>().toEqualTypeOf<
      typeof testPack.schemas.extraction.input.Type
    >();
    expectTypeOf<Extract<Started, { identity: "chooser" }>["input"]>().toEqualTypeOf<
      typeof testPack.schemas.decision.input.Type
    >();
    expectTypeOf<Extract<Started, { identity: "distiller" }>["input"]>().toEqualTypeOf<DistillerInput>();
    expectTypeOf<Extract<Started, { identity: "analyst" }>["input"]>().toEqualTypeOf<
      PlanningInput | InterpretingInput
    >();
    expectTypeOf<ProposalOf<"chooser">>().toEqualTypeOf<typeof testPack.schemas.decision.proposal.Type>();
    expectTypeOf<ProposalOf<"reader">>().toEqualTypeOf<typeof testPack.schemas.extraction.proposal.Type>();
    expectTypeOf<ProposalOf<"distiller">>().toEqualTypeOf<DistillerProposal>();
    expectTypeOf<ProposalOf<"analyst">>().toEqualTypeOf<PlannedQuery | Interpretation>();
  });

  it("records the endings without a proposal", () => {
    for (const tag of ["StoppedOnBudget", "MalformedOutput", "CallFailed"]) {
      expect(decodes(ended, { ...runEnded, ending: { _tag: tag } }), tag).toBe(true);
    }
  });

  it("refuses a run event missing its identity, level, purpose, input or proposal", () => {
    for (const key of ["identity", "level", "purpose", "input"]) {
      const { [key]: _dropped, ...rest } = runStarted;
      expect(decodes(started, rest), `RunStarted without ${key}`).toBe(false);
    }
    for (const key of ["identity", "level", "purpose"]) {
      const { [key]: _dropped, ...rest } = runEnded;
      expect(decodes(ended, rest), `RunEnded without ${key}`).toBe(false);
    }
    expect(decodes(ended, { ...runEnded, ending: { _tag: "Proposed" } })).toBe(false);
  });

  it("refuses invalid pack content in the input and the proposal", () => {
    const reading = { ...runStarted, step: "extract/student", identity: "reader" };
    expect(decodes(started, { ...reading, input: extractionInput })).toBe(true);
    expect(decodes(started, { ...reading, input: { jobId: UUID7, imageId: "not-a-hash" } })).toBe(false);
    expect(decodes(started, { ...runStarted, input: { ...decisionInput, precedentIds: ["p1"] } })).toBe(false);
    const wrongOutcome = { ...ruling, outcome: "grant" };
    expect(decodes(ended, { ...runEnded, ending: { _tag: "Proposed", proposal: wrongOutcome } })).toBe(false);
    const noConfidence = { outcome: "yes", reason: "x" };
    expect(decodes(ended, { ...runEnded, ending: { _tag: "Proposed", proposal: noConfidence } })).toBe(false);
  });

  it("builds from another pack", () => {
    const other = runEndedOf(otherPack);
    const settlement = { outcome: "defer", reason: "Needs a person.", confidence: 0.4 };
    const settled = { ...runEnded, identity: "settler", ending: { _tag: "Proposed", proposal: settlement } };
    expect(decodes(other, settled)).toBe(true);
    expect(decodes(other, { ...settled, ending: { _tag: "Proposed", proposal: ruling } })).toBe(false);
    expect(decodes(other, { ...runEnded, ending: { _tag: "Proposed", proposal: settlement } })).toBe(false);
  });
});

describe("purpose (REQ-022)", () => {
  const runAndCallEvents = [
    { name: "RunStarted", schema: runStartedOf(testPack), sample: runStarted },
    { name: "RunEnded", schema: runEndedOf(testPack), sample: runEnded },
    { name: "ModelCallStarted", schema: ModelCallStarted, sample: callStarted },
    { name: "ModelCallMetered", schema: ModelCallMetered, sample: samples.ModelCallMetered },
    { name: "ModelCallFailed", schema: ModelCallFailed, sample: samples.ModelCallFailed },
  ];

  it("passes the four purposes and refuses none or test", () => {
    for (const { name, schema, sample } of runAndCallEvents) {
      for (const purpose of ["live", "shadow", "replay", "question"]) {
        expect(decodes(schema, { ...sample, purpose }), `${name} ${purpose}`).toBe(true);
      }
      const { purpose: _dropped, ...withoutPurpose } = sample;
      expect(decodes(schema, withoutPurpose), `${name} without purpose`).toBe(false);
      expect(decodes(schema, { ...sample, purpose: "test" }), `${name} test`).toBe(false);
    }
  });
});

/** Whether a Schema's AST holds `Uint8Array` anywhere: fields, index signatures, members, elements, type parameters. */
const holdsBytes = (ast: SchemaAST.AST, seen: Set<SchemaAST.AST> = new Set()): boolean => {
  if (seen.has(ast)) return false;
  seen.add(ast);
  const annotations = ast.annotations as { readonly expected?: unknown } | undefined;
  const inEncoding = (ast.encoding ?? []).some((link) => holdsBytes(link.to, seen));
  switch (ast._tag) {
    case "Declaration":
      return (
        ast === Schema.Uint8Array.ast ||
        annotations?.expected === "Uint8Array" ||
        ast.typeParameters.some((parameter) => holdsBytes(parameter, seen)) ||
        inEncoding
      );
    case "Objects":
      return (
        ast.propertySignatures.some((property) => holdsBytes(property.type, seen)) ||
        ast.indexSignatures.some((index) => holdsBytes(index.parameter, seen) || holdsBytes(index.type, seen)) ||
        inEncoding
      );
    case "Union":
      return ast.types.some((member) => holdsBytes(member, seen)) || inEncoding;
    case "Arrays":
      return [...ast.elements, ...ast.rest].some((element) => holdsBytes(element, seen)) || inEncoding;
    case "Suspend":
      return holdsBytes(ast.thunk(), seen) || inEncoding;
    default:
      return inEncoding;
  }
};

describe("ModelCallFailed's failure", () => {
  it("records the five failures the gateway writes and refuses scripted-in-live, which no path records", () => {
    for (const failure of ["timeout", "transient", "provider", "daily-cap", "over-budget"]) {
      expect(decodes(ModelCallFailed, { ...samples.ModelCallFailed, failure }), failure).toBe(true);
    }
    // A scripted provider in a live database is refused before any call starts (the `ScriptedInLive` tag).
    expect(decodes(ModelCallFailed, { ...samples.ModelCallFailed, failure: "scripted-in-live" })).toBe(false);
  });
});

describe("events hold the image id, never bytes (REQ-336)", () => {
  it("finds the bytes in the Job message (control)", () => {
    expect(holdsBytes(jobOf(testPack).ast)).toBe(true);
  });

  it("finds no bytes in any event", () => {
    for (const schema of events) expect(holdsBytes(schema.ast), tagOf(schema)).toBe(false);
    expect(holdsBytes(eventOf(testPack).ast)).toBe(false);
  });
});

describe("pack content in the event constructors (REQ-365)", () => {
  const corrupted: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
    ["JobReceived", { item: { imageId: "not-a-hash" } }],
    ["DecisionIssued", { outcome: "grant" }],
    ["DecisionReversed", { judged: "deny" }],
    ["VerdictReceived", { verdict: "defer" }],
    ["VerdictReceived", { form: { kindSeen: "travel" } }],
    ["PolicyVersionStored", { policy: { rules: [] } }],
    ["BundleVersionPublished", { bundle: { ...bundle, values: {} } }],
    ["BundleVersionPublished", { bundle: { ...bundle, examples: [{ jobId: UUID7, answer: "grant" }] } }],
    ["ReplayEnded", { result: "grant" }],
  ];

  for (const [tag, change] of corrupted) {
    it(`${tag}: refuses invalid pack content ${JSON.stringify(change)}`, () => {
      const schema = events.find((event) => tagOf(event) === tag);
      if (schema === undefined) throw new Error(`no event ${tag}`);
      expect(decodes(schema, samples[tag])).toBe(true);
      expect(decodes(schema, { ...samples[tag], ...change })).toBe(false);
    });
  }
});
