/**
 * The pure fold of the `cost` export (story 42): one test per row of the plan's I/O matrix but the role row, over
 * hand-built stored events in append order. Every value is also encoded with `CostExport` (INV-9).
 */
import { describe, expect, it } from "@effect/vitest";
import type { ModelCallFailed, ModelCallMetered, ModelCallStarted } from "@kernel/domain/events/runs";
import { CallId, EventId, JobId, PriceListVersionId, RunId } from "@kernel/domain/ids";
import { CostExport } from "@kernel/domain/messages/out/exports/cost";
import type { Money, TokenCount } from "@kernel/domain/numbers";
import { type Level, type ModelReference, type Purpose, WorkingDay } from "@kernel/domain/vocabulary";
import { costOf, type DayRange, SCORING_MODEL } from "@kernel/kernel/outbox/cost";
import type { StoredEvent } from "@kernel/kernel/record/projection";
import { DateTime, Schema } from "effect";

// ── Fixtures ─────────────────────────────────────────────────────────

const uuid = (prefix: string, n: number) => `01937a00-0000-7000-8${prefix}-${n.toString(16).padStart(12, "0")}`;
let ids = 0;
const next = () => ++ids;
const JOB = JobId.make(uuid("001", 1));
const LIST_A = PriceListVersionId.make(uuid("002", 1));
const LIST_B = PriceListVersionId.make(uuid("002", 2));
const STUDENT: ModelReference = { provider: "scripted", modelId: "student-model" };
const TEACHER: ModelReference = { provider: "bedrock", modelId: "teacher-model" };
const SCORER: ModelReference = { provider: "typesafe", modelId: "scorer-model" };

/** Appends events in order, each on the day given. */
const log = () => {
  const stored: Array<StoredEvent> = [];
  let day = 3;
  const push = (event: { readonly _tag: string; readonly [key: string]: unknown }, jobId: JobId | null = JOB) => {
    const position = stored.length + 1;
    stored.push({
      id: EventId.make(uuid("009", position)),
      position,
      type: event._tag,
      jobId,
      executionId: null,
      stepName: null,
      callId: (event as { readonly callId?: string }).callId ?? null,
      workingDay: WorkingDay.make(day),
      recordedAt: DateTime.makeUnsafe(Date.UTC(2026, 11, day, 9, 0, position)),
      event: event as never,
    });
  };

  const runStarted = (identity: string, level: Level, purpose: Purpose = "live") => {
    const runId = RunId.make(uuid("004", next()));
    push({ _tag: "RunStarted", runId, identity, level, purpose, subject: { _tag: "Job", jobId: JOB }, step: "s" });
    return runId;
  };
  const runEnded = (runId: RunId, ending: "Proposed" | "StoppedOnBudget" | "CallFailed" = "Proposed") =>
    push({ _tag: "RunEnded", runId, ending: { _tag: ending } });
  const started = (model: ModelReference, runId?: RunId, purpose: Purpose = "live") => {
    const callId = CallId.make(uuid("003", next()));
    const event: ModelCallStarted & { readonly [key: string]: unknown } = {
      _tag: "ModelCallStarted",
      callId,
      subject: { _tag: "Job", jobId: JOB },
      ...(runId === undefined ? {} : { runId }),
      step: "s",
      purpose,
      model,
      scoring: runId === undefined,
    };
    push(event);
    return callId;
  };
  const tokens = (value: number, label: TokenCount["label"] = "reported"): TokenCount => ({
    value,
    label,
    source: label === "estimated" ? "scripted" : "provider",
  });
  const metered = (
    callId: CallId,
    a: {
      readonly input?: TokenCount;
      readonly output?: TokenCount;
      readonly cost?: Money;
      readonly reported?: boolean;
    },
    purpose: Purpose = "live",
  ) => {
    const event: ModelCallMetered & { readonly [key: string]: unknown } = {
      _tag: "ModelCallMetered",
      callId,
      purpose,
      ...(a.input === undefined ? {} : { inputTokens: a.input }),
      ...(a.output === undefined ? {} : { outputTokens: a.output }),
      ...(a.cost === undefined ? {} : { cost: a.cost }),
      providerReported: a.reported ?? true,
    };
    push(event);
  };
  const failed = (callId: CallId, failure: ModelCallFailed["failure"]) =>
    push({ _tag: "ModelCallFailed", callId, purpose: "live", failure });
  /** A priced call that answered: started and metered. */
  const priced = (model: ModelReference, runId: RunId | undefined, microUsd: number, list = LIST_A) => {
    const callId = started(model, runId);
    metered(callId, {
      input: tokens(100),
      output: tokens(10),
      cost: { microUsd, label: "converted", priceListVersionId: list },
    });
    return callId;
  };
  return {
    stored,
    onDay: (d: number) => {
      day = d;
    },
    runStarted,
    runEnded,
    started,
    metered,
    failed,
    priced,
    tokens,
  };
};

/** The fold, checked against the Schema the Outbox encodes with. */
const fold = (stored: ReadonlyArray<StoredEvent>, range?: DayRange) => {
  const value = costOf(stored, range);
  expect(() => Schema.encodeUnknownSync(CostExport)(value)).not.toThrow();
  return value;
};

const counted = (value: number) => ({ value, label: "counted" });

// ── The matrix ───────────────────────────────────────────────────────

describe("costOf (story 42)", () => {
  it("REQ-176: two models: one row each, calls, runs, tokens and money summed, naming the price list", () => {
    const l = log();
    const s1 = l.runStarted("extraction", "student");
    l.priced(STUDENT, s1, 40);
    l.priced(STUDENT, s1, 2);
    l.runEnded(s1);
    const s2 = l.runStarted("extraction", "student");
    l.priced(STUDENT, s2, 8);
    l.runEnded(s2);
    const t = l.runStarted("extraction", "teacher");
    l.priced(TEACHER, t, 500);
    l.runEnded(t);

    const value = fold(l.stored);
    expect(value.rows).toEqual([
      {
        identity: "extraction",
        model: STUDENT,
        level: "student",
        purpose: "live",
        calls: counted(3),
        runs: counted(2),
        budgetStops: counted(0),
        unreported: counted(0),
        inputTokens: { value: 300, label: "reported", source: "provider" },
        outputTokens: { value: 30, label: "reported", source: "provider" },
        cost: { microUsd: 50, label: "converted", priceListVersionId: LIST_A },
      },
      {
        identity: "extraction",
        model: TEACHER,
        level: "teacher",
        purpose: "live",
        calls: counted(1),
        runs: counted(1),
        budgetStops: counted(0),
        unreported: counted(0),
        inputTokens: { value: 100, label: "reported", source: "provider" },
        outputTokens: { value: 10, label: "reported", source: "provider" },
        cost: { microUsd: 500, label: "converted", priceListVersionId: LIST_A },
      },
    ]);
    expect(value.budgetStops).toEqual([]);
    expect(value.unreportedCalls).toEqual([]);
  });

  it("REQ-176: two price lists: two rows; the tuple's costless calls sit in the row of its latest list", () => {
    const l = log();
    const run = l.runStarted("decision", "student");
    const early = l.started(STUDENT, run);
    l.failed(early, "provider");
    l.priced(STUDENT, run, 10, LIST_A);
    l.priced(STUDENT, run, 20, LIST_B);
    const unpriced = l.started(STUDENT, run);
    l.metered(unpriced, { input: l.tokens(5), output: l.tokens(1) });
    l.runEnded(run);

    const value = fold(l.stored);
    expect(value.rows.map((r) => [r.cost?.priceListVersionId, r.calls.value, r.cost?.microUsd, r.runs.value])).toEqual([
      // The first row's first event is the failed call's start: it joined the latest list's row.
      [LIST_B, 3, 20, 1],
      [LIST_A, 1, 10, 0],
    ]);
    // The unpriced call's tokens are in its row's sum.
    expect(value.rows[0]?.inputTokens?.value).toBe(105);
  });

  it("REQ-176: a scoring call is the scoring model's: no level, no run", () => {
    const l = log();
    l.priced(SCORER, undefined, 3);
    const value = fold(l.stored);
    expect(value.rows).toHaveLength(1);
    const [row] = value.rows;
    expect(row?.identity).toBe(SCORING_MODEL);
    expect(row).not.toHaveProperty("level");
    expect(row?.runs).toEqual(counted(0));
    expect(row?.calls).toEqual(counted(1));
  });

  it("REQ-177, INV-8: a budget stop is counted on its run's row and listed with run, identity, level, model and time", () => {
    const l = log();
    const run = l.runStarted("decision", "teacher");
    const call = l.started(TEACHER, run);
    l.failed(call, "over-budget");
    // The run ends the next day: the stop keeps its start's day and time, the day that puts it in a range.
    l.onDay(4);
    l.runEnded(run, "StoppedOnBudget");

    const value = fold(l.stored);
    expect(value.rows[0]?.budgetStops).toEqual(counted(1));
    expect(value.rows[0]?.runs).toEqual(counted(1));
    const runStart = l.stored[0];
    expect(value.budgetStops).toEqual([
      {
        runId: run,
        identity: "decision",
        level: "teacher",
        purpose: "live",
        model: TEACHER,
        workingDay: 3,
        at: runStart?.recordedAt,
        jobId: JOB,
      },
    ]);
  });

  it("REQ-177, AD-7: an answer without usage is counted and listed as answered, in no token or cost sum", () => {
    const l = log();
    const run = l.runStarted("extraction", "student");
    l.priced(STUDENT, run, 7);
    const bare = l.started(STUDENT, run);
    l.metered(bare, { reported: false });
    l.runEnded(run);

    const value = fold(l.stored);
    const [row] = value.rows;
    expect(row?.calls).toEqual(counted(2));
    expect(row?.unreported).toEqual(counted(1));
    expect(row?.cost?.microUsd).toBe(7);
    expect(row?.inputTokens?.value).toBe(100);
    expect(value.unreportedCalls).toEqual([
      {
        callId: bare,
        identity: "extraction",
        level: "student",
        purpose: "live",
        model: STUDENT,
        workingDay: 3,
        at: l.stored[3]?.recordedAt,
        jobId: JOB,
        answered: true,
      },
    ]);
  });

  it("REQ-286: a call with no end event is listed as not answered and counted as unreported", () => {
    const l = log();
    const run = l.runStarted("decision", "student");
    const killed = l.started(STUDENT, run);

    const value = fold(l.stored);
    expect(value.rows[0]?.unreported).toEqual(counted(1));
    expect(value.rows[0]?.calls).toEqual(counted(1));
    expect(value.unreportedCalls.map((c) => [c.callId, c.answered])).toEqual([[killed, false]]);
  });

  it("INV-7: failed calls are counted under calls, never as unreported", () => {
    const l = log();
    const run = l.runStarted("decision", "student");
    for (const failure of ["daily-cap", "over-budget", "provider"] as const) l.failed(l.started(STUDENT, run), failure);
    l.runEnded(run, "CallFailed");

    const value = fold(l.stored);
    expect(value.rows[0]?.calls).toEqual(counted(3));
    expect(value.rows[0]?.unreported).toEqual(counted(0));
    expect(value.unreportedCalls).toEqual([]);
  });

  it("INV-9: a costless row has no cost and no price list; without any count it has no tokens", () => {
    const l = log();
    const run = l.runStarted("decision", "teacher");
    const tokensOnly = l.started(TEACHER, run);
    l.metered(tokensOnly, { input: l.tokens(4, "estimated"), output: l.tokens(2) });
    const scorer = l.started(SCORER);
    l.failed(scorer, "provider");
    l.runEnded(run);

    const value = fold(l.stored);
    const [teacher, scoring] = value.rows;
    expect(teacher).not.toHaveProperty("cost");
    // The least trusted label and the scripted source win.
    expect(teacher?.inputTokens).toEqual({ value: 4, label: "estimated", source: "scripted" });
    expect(teacher?.outputTokens).toEqual({ value: 2, label: "reported", source: "provider" });
    expect(scoring).not.toHaveProperty("cost");
    expect(scoring).not.toHaveProperty("inputTokens");
    expect(scoring).not.toHaveProperty("outputTokens");
  });

  it("AD-21: calls and runs of purpose question are in no row and no list", () => {
    const l = log();
    const run = l.runStarted("analyst", "teacher", "question");
    const call = l.started(TEACHER, run, "question");
    l.metered(call, { reported: false }, "question");
    l.started(TEACHER, run, "question");
    l.runEnded(run, "StoppedOnBudget");
    expect(fold(l.stored)).toEqual({ _tag: "cost", rows: [], budgetStops: [], unreportedCalls: [] });
  });

  it("REQ-176: a day range keeps calls and runs started in it", () => {
    const l = log();
    const r3 = l.runStarted("extraction", "student");
    l.priced(STUDENT, r3, 1);
    l.runEnded(r3, "StoppedOnBudget");
    l.priced(SCORER, undefined, 2);
    l.onDay(4);
    const r4 = l.runStarted("extraction", "student");
    l.priced(STUDENT, r4, 30);
    l.started(STUDENT, r4);
    l.runEnded(r4, "StoppedOnBudget");

    const value = fold(l.stored, { fromDay: 4, toDay: 4 });
    expect(value.rows).toHaveLength(1);
    expect(value.rows[0]?.calls).toEqual(counted(2));
    expect(value.rows[0]?.runs).toEqual(counted(1));
    expect(value.rows[0]?.cost?.microUsd).toBe(30);
    expect(value.budgetStops.map((s) => s.runId)).toEqual([r4]);
    expect(value.unreportedCalls).toHaveLength(1);
    // No params: the whole record.
    expect(fold(l.stored).rows.map((r) => r.calls.value)).toEqual([3, 1]);
  });

  it("REQ-176: a call in range whose run started before it counts; the run does not", () => {
    const l = log();
    const run = l.runStarted("decision", "teacher");
    l.priced(TEACHER, run, 5);
    l.onDay(4);
    l.priced(TEACHER, run, 6);
    l.runEnded(run, "StoppedOnBudget");
    const value = fold(l.stored, { fromDay: 4 });
    expect(value.rows[0]?.calls).toEqual(counted(1));
    expect(value.rows[0]?.runs).toEqual(counted(0));
    expect(value.rows[0]?.budgetStops).toEqual(counted(0));
    expect(value.budgetStops).toEqual([]);
  });

  it("REQ-176: a partial range is open on its missing side; fromDay above toDay is empty", () => {
    const l = log();
    l.priced(SCORER, undefined, 1);
    l.onDay(4);
    l.priced(SCORER, undefined, 2);
    l.onDay(5);
    l.priced(SCORER, undefined, 4);
    expect(fold(l.stored, { fromDay: 4 }).rows[0]?.cost?.microUsd).toBe(6);
    expect(fold(l.stored, { toDay: 4 }).rows[0]?.cost?.microUsd).toBe(3);
    expect(fold(l.stored, { fromDay: 5, toDay: 4 })).toEqual({
      _tag: "cost",
      rows: [],
      budgetStops: [],
      unreportedCalls: [],
    });
  });
});
