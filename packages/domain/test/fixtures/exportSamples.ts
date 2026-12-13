/**
 * JSON samples of every out message and export, built for the stub pack. Times are ISO strings: decode them through
 * `Schema.toCodecJson`, as the HTTP layer does.
 */
import { SHA256, UUID7, UUID7_B } from "../helpers.js";

export const AT = "2026-12-12T10:00:00.000Z";
const money = { microUsd: 1200, label: "counted", priceListVersionId: UUID7 };
const count = (value: number) => ({ value, label: "counted" });
const tokens = { value: 300, label: "reported", source: "provider" };
const precedent = { policyRef: "r1", ruling: "Small items pass." };

export const decision = {
  _tag: "Decision",
  jobId: UUID7,
  outcome: "yes",
  reason: "Within the limit.",
  provisional: true,
};
export const handOff = { _tag: "HandOff", jobId: UUID7 };

export const jobsRow = {
  jobId: UUID7,
  at: AT,
  workingDay: 3,
  imageIds: [SHA256],
  status: "decided",
  decision,
};
export const traceEntry = {
  eventId: UUID7,
  at: AT,
  workingDay: 3,
  event: "ModelCallMetered",
  callId: UUID7_B,
  purpose: "live",
  score: { value: 0.93, label: "reported" },
  inputTokens: tokens,
  outputTokens: tokens,
  cost: money,
};
/** A choice set's key: a content hash, opaque. */
export const CHOICES_KEY = "c".repeat(64);
export const financeQueueRow = { jobId: UUID7, imageIds: [SHA256], workingDay: 3, choices: CHOICES_KEY };
export const financeQueueChoices = { key: CHOICES_KEY, policy: { rules: [{ id: "r1" }] }, categories: ["plain"] };
export const energyPerDecision = {
  workingDay: 3,
  kind: "travel",
  level: "student",
  purpose: "live",
  decisions: count(40),
  energy: money,
};
export const costRow = {
  identity: "reader",
  model: { provider: "bedrock", modelId: "model-a" },
  level: "teacher",
  purpose: "live",
  calls: count(10),
  runs: count(5),
  budgetStops: count(0),
  unreported: count(1),
  inputTokens: tokens,
  outputTokens: tokens,
  cost: money,
};
export const evalsRow = {
  bundleVersionId: UUID7,
  kind: "travel",
  judged: count(437),
  countedErrors: count(0),
  replayed: count(437),
  look: count(437),
  signer: UUID7_B,
  earned: true,
  alarm: false,
  upperBound: { value: 0.0068, label: "estimated" },
};
export const settingChange = {
  changeId: UUID7,
  setting: "intake-threshold",
  value: 0.8,
  who: "bootstrap",
  why: "Seed.",
  at: AT,
  workingDay: 0,
  state: "applied",
};
export const memoryPrecedent = {
  precedentId: UUID7,
  kind: "travel",
  memoryVersionId: UUID7_B,
  precedent,
  review: { reviewId: UUID7, producer: { _tag: "Run", runId: UUID7_B }, reviewer: { _tag: "User", userId: UUID7 } },
};
export const drillRow = {
  workingDay: 9,
  energyPerDecision: money,
  judged: count(60),
  countedErrors: count(3),
  alarm: true,
  demoted: ["travel"],
  bundleVersionId: UUID7,
  closeAttempt: { value: 1, label: "counted" },
};

/** One valid sample per export, keyed by its tag. */
export const exportSamples: Readonly<Record<string, Record<string, unknown>>> = {
  jobs: {
    _tag: "jobs",
    rows: [jobsRow, { ...jobsRow, status: "handed-off", decision: undefined, handOff }].map((row) =>
      Object.fromEntries(Object.entries(row).filter(([, value]) => value !== undefined)),
    ),
  },
  trace: {
    _tag: "trace",
    jobId: UUID7,
    entries: [
      traceEntry,
      { eventId: UUID7_B, at: AT, workingDay: 3, event: "DecisionIssued", outcome: "yes", reason: "Fine." },
      {
        eventId: UUID7_B,
        at: AT,
        workingDay: 3,
        event: "RunStarted",
        runId: UUID7,
        identity: "reader",
        budgetLimit: { value: 2400, label: "counted" },
      },
      // Story 33: what the events already carry.
      {
        eventId: UUID7_B,
        at: AT,
        workingDay: 3,
        event: "ModelCallStarted",
        callId: UUID7_B,
        model: { provider: "scripted", modelId: "model-a" },
      },
      { eventId: UUID7_B, at: AT, workingDay: 3, event: "ModelCallFailed", callId: UUID7_B, failure: "timeout" },
      {
        eventId: UUID7_B,
        at: AT,
        workingDay: 3,
        event: "LevelChosen",
        level: "teacher",
        triggers: ["over-limit"],
        earned: false,
        shadow: true,
        bundleVersionId: UUID7,
      },
      {
        eventId: UUID7_B,
        at: AT,
        workingDay: 3,
        event: "FieldChecked",
        scores: [{ field: "amount", score: { value: 0.41, label: "counted" } }],
        threshold: { value: 0.9, label: "counted" },
        passed: false,
      },
      {
        eventId: UUID7_B,
        at: AT,
        workingDay: 3,
        event: "ReasonChecked",
        passed: true,
        checks: [{ check: "clause-exists", passed: true }],
      },
      { eventId: UUID7_B, at: AT, workingDay: 3, event: "VerdictReceived", outcome: "no", judge: UUID7 },
      { eventId: UUID7_B, at: AT, workingDay: 3, event: "DecisionReversed", issued: "yes", judged: "no" },
    ],
    summary: { submitter: UUID7, policyVersionId: UUID7, kind: "travel", bundleVersionId: UUID7 },
    energy: {
      live: { money },
      total: { money, priceListVersionIds: [UUID7, UUID7_B] },
      unpricedCalls: { value: 1, label: "counted" },
    },
  },
  financeQueue: {
    _tag: "financeQueue",
    rows: [financeQueueRow],
    days: [{ workingDay: 3, drawn: count(90), judged: count(12), excess: { value: 35, label: "counted" } }],
    choices: [financeQueueChoices],
    closedThrough: 3,
  },
  energy: {
    _tag: "energy",
    perDecision: [energyPerDecision],
    humanMinutes: [{ workingDay: 3, minutes: { value: 12, label: "estimated" } }],
    perQuestion: [{ questionId: UUID7, cost: money }],
    distillation: [{ kind: "travel", energy: money }],
  },
  cost: { _tag: "cost", rows: [costRow] },
  evals: {
    _tag: "evals",
    rows: [evalsRow],
    promotions: [{ promotionId: UUID7, bundleVersionId: UUID7_B, state: "awaiting-signature", kinds: ["travel"] }],
  },
  settingsLog: {
    _tag: "settingsLog",
    current: [{ setting: "intake-threshold", value: 0.8 }],
    changes: [
      settingChange,
      // Keys in the Schema's order: the round trip compares the encoded JSON text.
      {
        ...settingChange,
        who: UUID7,
        state: "confirmed",
        confirmer: UUID7_B,
        whoName: "Elif Şahin",
        confirmerName: "Mert Kaya",
      },
    ],
    bundles: [
      { bundleVersionId: UUID7, model: { provider: "scripted", modelId: "weak" }, memoryVersionId: UUID7_B, at: AT },
    ],
    models: {
      teacher: { provider: "bedrock", modelId: "teacher", maxOutputTokens: { value: 8192, label: "reported" } },
      scoring: { provider: "typesafe", modelId: "jev" },
      analyst: { provider: "bedrock", modelId: "teacher", maxOutputTokens: { value: 8192, label: "reported" } },
    },
    suggestedBudgets: [
      { identity: "extractor", microUsd: { value: 4500, label: "estimated" }, runs: { value: 10, label: "counted" } },
    ],
    policy: { number: { value: 2, label: "counted" }, hash: "a".repeat(64) },
  },
  memory: {
    _tag: "memory",
    precedents: [memoryPrecedent],
    capacity: [{ kind: "travel", used: count(4), limit: count(20) }],
    versions: [{ memoryVersionId: UUID7_B, number: count(2), at: AT }],
    merges: [
      {
        distillationId: UUID7,
        kind: "travel",
        memoryVersionId: UUID7_B,
        entry: { statements: [{ text: "Merged.", sourceIds: [UUID7] }] },
        review: {
          reviewId: UUID7,
          producer: { _tag: "Run", runId: UUID7 },
          reviewer: { _tag: "Rule", rule: "replay-unchanged" },
        },
        replay: { cases: count(3), changedCases: count(0) },
      },
    ],
    pendingMerges: [
      { distillationId: UUID7, kind: "travel", entry: { statements: [{ text: "Merged.", sourceIds: [UUID7] }] } },
    ],
    proposals: [{ proposalId: UUID7, kind: "travel", precedent }],
    archive: [{ precedentId: UUID7, kind: "travel", precedent, mergeId: UUID7_B, memoryVersionId: UUID7 }],
    handedInput: {
      identity: "distiller",
      input: { kind: "travel", memoryVersionId: UUID7_B, precedentIds: [UUID7], budgetLimit: 50_000 },
    },
  },
  drill: { _tag: "drill", rows: [drillRow] },
  session: {
    _tag: "session",
    userId: UUID7,
    name: "Ada",
    role: "operator",
    mode: "simulation",
    anchorDate: "2026-12-01",
    workingDay: 9,
    questionsPerDay: 30,
  },
  updates: { _tag: "updates", eventId: UUID7, subject: { _tag: "Job", jobId: UUID7_B } },
  answer: {
    _tag: "answer",
    questionId: UUID7,
    result: {
      _tag: "Answered",
      query: { _tag: "jobs", filters: { fromDay: 1 }, aggregate: { _tag: "Count" }, rowCap: 50 },
      rows: [
        { _tag: "jobs", rowId: "r1", row: jobsRow },
        { _tag: "energy", rowId: "r2", row: energyPerDecision },
      ],
      figures: [{ name: "count", value: count(2) }],
      interpretation: { _tag: "ModelInterpretation", text: "Two jobs, see r1.", citedRowIds: ["r1"] },
    },
  },
};

/** One invalid sample per export: each breaks one rule of its Schema. */
export const invalidExportSamples: Readonly<Record<string, Record<string, unknown>>> = {
  jobs: { _tag: "jobs", rows: [{ ...jobsRow, status: "pending" }] },
  trace: { _tag: "trace", jobId: UUID7, entries: [{ ...traceEntry, cost: { microUsd: 1200 } }] },
  financeQueue: { _tag: "financeQueue", rows: [{ ...financeQueueRow, imageIds: [] }], days: [], choices: [] },
  energy: {
    _tag: "energy",
    perDecision: [{ ...energyPerDecision, purpose: "question" }],
    humanMinutes: [],
    perQuestion: [],
    distillation: [],
  },
  cost: { _tag: "cost", rows: [{ ...costRow, calls: 10 }] },
  evals: { _tag: "evals", rows: [{ ...evalsRow, upperBound: 0.0068 }], promotions: [] },
  settingsLog: {
    _tag: "settingsLog",
    current: [],
    changes: [{ ...settingChange, why: "" }],
    bundles: [],
    models: {
      teacher: { provider: "scripted", modelId: "t" },
      scoring: { provider: "scripted", modelId: "s" },
      analyst: { provider: "scripted", modelId: "t" },
    },
  },
  memory: {
    _tag: "memory",
    precedents: [],
    capacity: [{ kind: "travel", used: count(4), limit: 20 }],
    versions: [],
    merges: [],
    pendingMerges: [],
    proposals: [],
    archive: [],
  },
  drill: { _tag: "drill", rows: [{ ...drillRow, demoted: "travel" }] },
  session: {
    _tag: "session",
    userId: UUID7,
    name: "Ada",
    role: "admin",
    mode: "simulation",
    anchorDate: "2026-12-01",
    workingDay: 9,
  },
  updates: { _tag: "updates", eventId: "not-an-id" },
  answer: { _tag: "answer", questionId: UUID7, result: { _tag: "Refused", refusal: "TooHard" } },
};
