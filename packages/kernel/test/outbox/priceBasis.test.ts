/**
 * The exports carry the basis of their money (story 63, REQ-591, REQ-592): the `cost` rows, the `energy` export's
 * per-decision rows, question and distillation rows, and the drill's energy per decision. A row of list-price
 * equivalent money says so, a row that mixes it with billed money says it includes some, a billed row has no basis.
 */
import { describe, expect, it } from "@effect/vitest";
import type { ModelCallMetered, ModelCallStarted } from "@kernel/domain/events/runs";
import { CallId, EventId, JobId, PriceListVersionId, RunId } from "@kernel/domain/ids";
import { CostExport } from "@kernel/domain/messages/out/exports/cost";
import { EnergyPerDecision } from "@kernel/domain/messages/out/exports/energy";
import type { Money, MoneyBasis } from "@kernel/domain/numbers";
import { type Level, type ModelReference, WorkingDay } from "@kernel/domain/vocabulary";
import { costOf } from "@kernel/kernel/outbox/cost";
import { type DistillationCallRow, distillationCostsOf } from "@kernel/kernel/outbox/distillationCost";
import { energyPerDecisionOf } from "@kernel/kernel/outbox/drill";
import { type QuestionCallRow, questionCostsOf } from "@kernel/kernel/outbox/questionCost";
import { energyRowsOf, type JobRow } from "@kernel/kernel/record/energy";
import type { StoredEvent } from "@kernel/kernel/record/projection";
import { DateTime, Schema } from "effect";

const uuid = (prefix: string, n: number) => `01937a00-0000-7000-8${prefix}-${n.toString(16).padStart(12, "0")}`;
const PRICES = PriceListVersionId.make(uuid("063", 1));
const LPE = "list-price equivalent" as const;
const INCLUDES = "includes list-price equivalent" as const;
const GO: ModelReference = { provider: "opencode-go", modelId: "test-teacher-model" };
const BEDROCK: ModelReference = { provider: "bedrock", modelId: "test-bedrock-model" };

const money = (microUsd: number, basis?: MoneyBasis): Money => ({
  microUsd,
  label: "converted",
  priceListVersionId: PRICES,
  ...(basis === undefined ? {} : { basis }),
});

let ids = 0;
const next = () => ++ids;

// ── cost ─────────────────────────────────────────────────────────────

const costLog = () => {
  const job = JobId.make(uuid("001", next()));
  const stored: Array<StoredEvent> = [];
  const push = (event: { readonly _tag: string; readonly [key: string]: unknown }) => {
    const position = stored.length + 1;
    stored.push({
      id: EventId.make(uuid("009", next())),
      position,
      type: event._tag,
      jobId: job,
      executionId: null,
      stepName: null,
      callId: (event as { readonly callId?: string }).callId ?? null,
      workingDay: WorkingDay.make(3),
      recordedAt: DateTime.makeUnsafe(Date.UTC(2026, 11, 3, 9, 0, position)),
      event: event as never,
    });
  };
  const run = (level: Level) => {
    const runId = RunId.make(uuid("004", next()));
    push({
      _tag: "RunStarted",
      runId,
      identity: "extraction",
      level,
      purpose: "live",
      subject: { _tag: "Job", jobId: job },
      step: "s",
    });
    return runId;
  };
  const priced = (model: ModelReference, runId: RunId, cost: Money) => {
    const callId = CallId.make(uuid("003", next()));
    const started: ModelCallStarted & { readonly [key: string]: unknown } = {
      _tag: "ModelCallStarted",
      callId,
      subject: { _tag: "Job", jobId: job },
      runId,
      step: "s",
      purpose: "live",
      model,
      scoring: false,
    };
    push(started);
    const metered: ModelCallMetered & { readonly [key: string]: unknown } = {
      _tag: "ModelCallMetered",
      callId,
      purpose: "live",
      inputTokens: { value: 100, label: "reported", source: "provider" },
      outputTokens: { value: 10, label: "reported", source: "provider" },
      cost,
      providerReported: true,
    };
    push(metered);
  };
  const end = (runId: RunId) => push({ _tag: "RunEnded", runId, ending: { _tag: "Proposed" } });
  return { stored, run, priced, end };
};

const fold = (stored: ReadonlyArray<StoredEvent>) => {
  const value = costOf(stored);
  expect(() => Schema.encodeUnknownSync(CostExport)(value)).not.toThrow();
  return value;
};

describe("costOf: basis (story 63, REQ-591)", () => {
  it("an OpenCode Go row priced list-price equivalent says so; the Bedrock billed row has no basis", () => {
    const l = costLog();
    const teacher = l.run("teacher");
    l.priced(GO, teacher, money(300, LPE));
    l.end(teacher);
    const student = l.run("student");
    l.priced(BEDROCK, student, money(40));
    l.end(student);

    const rows = fold(l.stored).rows;
    const go = rows.find((r) => r.model.provider === "opencode-go");
    const bedrock = rows.find((r) => r.model.provider === "bedrock");
    expect(go?.cost).toEqual(money(300, LPE));
    expect(bedrock?.cost).toEqual(money(40));
    expect(bedrock?.cost !== undefined && "basis" in bedrock.cost).toBe(false);
  });

  it("two list-price-equivalent calls of one row stay list-price equivalent", () => {
    const l = costLog();
    const teacher = l.run("teacher");
    l.priced(GO, teacher, money(300, LPE));
    l.priced(GO, teacher, money(20, LPE));
    l.end(teacher);
    expect(fold(l.stored).rows.map((r) => r.cost)).toEqual([money(320, LPE)]);
  });

  it("a row summing a list-price-equivalent call and a billed call of the same key includes list-price equivalent", () => {
    const l = costLog();
    const teacher = l.run("teacher");
    l.priced(GO, teacher, money(300, LPE));
    l.priced(GO, teacher, money(20));
    l.end(teacher);
    expect(fold(l.stored).rows.map((r) => r.cost)).toEqual([money(320, INCLUDES)]);
  });

  it("billed then list-price equivalent in the same row also includes it", () => {
    const l = costLog();
    const teacher = l.run("teacher");
    l.priced(GO, teacher, money(0));
    l.priced(GO, teacher, money(300, LPE));
    l.end(teacher);
    expect(fold(l.stored).rows.map((r) => r.cost)).toEqual([money(300, INCLUDES)]);
  });
});

// ── energy rows ──────────────────────────────────────────────────────

const row = (jobId: JobId, event: { readonly _tag: string; readonly [key: string]: unknown }): JobRow => ({
  workingDay: 3,
  jobId,
  event,
});

const call = (jobId: JobId, cost: Money, model: ModelReference = GO): Array<JobRow> => {
  const callId = CallId.make(uuid("003", next()));
  return [
    row(jobId, {
      _tag: "ModelCallStarted",
      callId,
      subject: { _tag: "Job", jobId },
      step: "decide/teacher",
      purpose: "live",
      model,
      scoring: false,
    }),
    row(jobId, { _tag: "ModelCallMetered", callId, purpose: "live", cost, providerReported: true }),
  ];
};

const decided = (jobId: JobId, level: Level, calls: ReadonlyArray<Array<JobRow>>): Array<JobRow> => [
  row(jobId, { _tag: "JobReceived", jobId }),
  ...calls.flat(),
  row(jobId, {
    _tag: "DecisionIssued",
    jobId,
    outcome: "yes",
    reason: "Fine.",
    provisional: true,
    by: { _tag: "Run", runId: RunId.make(uuid("004", next())), level },
  }),
];

const perDecision = (rows: ReadonlyArray<JobRow>) => {
  const out = energyRowsOf(rows, 3, 3).perDecision;
  for (const r of out) expect(() => Schema.encodeUnknownSync(EnergyPerDecision)(r)).not.toThrow();
  return out;
};

describe("energyRowsOf: basis (story 63, REQ-592)", () => {
  it("a decision whose live calls are list-price equivalent carries the basis on its energy", () => {
    const j = JobId.make(uuid("001", next()));
    const [only] = perDecision(decided(j, "teacher", [call(j, money(100, LPE)), call(j, money(50, LPE))]));
    expect(only?.energy).toEqual(money(150, LPE));
  });

  it("a row summing list-price-equivalent and billed money includes list-price equivalent", () => {
    const a = JobId.make(uuid("001", next()));
    const b = JobId.make(uuid("001", next()));
    const rows = [
      ...decided(a, "teacher", [call(a, money(100, LPE))]),
      ...decided(b, "teacher", [call(b, money(30), BEDROCK)]),
    ];
    const [only] = perDecision(rows);
    expect(only?.decisions.value).toBe(2);
    expect(only?.energy).toEqual(money(130, INCLUDES));
  });

  it("billed rows carry no basis", () => {
    const j = JobId.make(uuid("001", next()));
    const [only] = perDecision(decided(j, "student", [call(j, money(30), BEDROCK)]));
    expect(only?.energy).toEqual(money(30));
    expect(only !== undefined && "basis" in only.energy).toBe(false);
  });
});

// ── question, distillation, drill ────────────────────────────────────

describe("questionCostsOf: basis (story 63, REQ-592)", () => {
  const Q1 = uuid("071", 1);
  const Q2 = uuid("071", 2);
  const Q3 = uuid("071", 3);
  const priced = (questionId: string, cost: Money): QuestionCallRow => ({
    questionId,
    workingDay: 3,
    metered: { cost, providerReported: true },
  });

  it("list-price equivalent, mixed and billed questions", () => {
    const out = questionCostsOf([
      priced(Q1, money(10, LPE)),
      priced(Q1, money(5, LPE)),
      priced(Q2, money(10, LPE)),
      priced(Q2, money(5)),
      priced(Q3, money(7)),
    ]);
    expect(out.perQuestion.map((q) => q.cost)).toEqual([money(15, LPE), money(15, INCLUDES), money(7)]);
    expect("basis" in (out.perQuestion[2]?.cost ?? {})).toBe(false);
  });
});

describe("distillationCostsOf: basis (story 63, REQ-592)", () => {
  const priced = (kind: string, cost: Money): DistillationCallRow => ({
    kind,
    metered: { cost, providerReported: true },
  });

  it("list-price equivalent, mixed and billed kinds", () => {
    const out = distillationCostsOf([
      priced("meals", money(10, LPE)),
      priced("meals", money(5, LPE)),
      priced("taxi", money(10)),
      priced("taxi", money(5, LPE)),
      priced("hotel", money(7)),
    ]);
    expect(out.distillation).toEqual([
      { kind: "meals", energy: money(15, LPE) },
      { kind: "taxi", energy: money(15, INCLUDES) },
      { kind: "hotel", energy: money(7) },
    ]);
    expect("basis" in (out.distillation[2]?.energy ?? {})).toBe(false);
  });
});

describe("energyPerDecisionOf: basis (story 63, REQ-592)", () => {
  const live = (decisions: number, energy: Money): EnergyPerDecision => ({
    workingDay: WorkingDay.make(3),
    purpose: "live",
    decisions: { value: decisions, label: "counted" } as EnergyPerDecision["decisions"],
    energy,
  });

  it("list-price-equivalent rows stay list-price equivalent", () => {
    expect(energyPerDecisionOf([live(1, money(10, LPE)), live(1, money(30, LPE))])).toEqual(money(20, LPE));
  });

  it("a day mixing billed and list-price-equivalent rows includes list-price equivalent", () => {
    expect(energyPerDecisionOf([live(1, money(10)), live(1, money(30, LPE))])).toEqual(money(20, INCLUDES));
  });

  it("billed rows give no basis", () => {
    const value = energyPerDecisionOf([live(2, money(10))]);
    expect(value).toEqual(money(5));
    expect(value !== undefined && "basis" in value).toBe(false);
  });
});
