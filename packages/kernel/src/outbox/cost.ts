/**
 * The `cost` export (story 42, REQ-176, REQ-177, REQ-286, INV-7, INV-8, INV-9): what the model calls cost, by
 * identity, model and provider (and level, purpose and price-list version), with the runs the gateway stopped on their
 * budget and the calls without a provider report. Read-only: nothing is written.
 *
 * Params `{ fromDay?, toDay? }`, each side open when absent; no params reads the whole record. A call belongs to the
 * range by the working day of its `ModelCallStarted`, a run by that of its `RunStarted`. Params that do not decode are
 * `NotVisible`; `fromDay > toDay` is empty, with no query. Otherwise one query over `record.events` reads the run and
 * call events, and the pure fold `costOf` turns them into the export.
 *
 * The fold:
 * - A call with a `runId` takes its identity and level from that run's `RunStarted`; a call without one is the scoring
 *   model's: identity `scoring model`, no level, no run.
 * - Row key: identity, provider, model id, level, purpose, price-list version. A priced call names its own version; a
 *   costless call takes the version of the latest priced call of its (identity, model, level, purpose), else none.
 * - A run counts once, on the row of its last counted call, and its budget stop with it. A run with no counted call is
 *   in no row; its budget stop is still listed, without a model. A budget stop's working day and time are its
 *   `RunStarted`'s, the day that puts it in the range.
 * - A call without a provider report: no end event (`answered` false), or `ModelCallMetered` with `providerReported`
 *   false (`answered` true). A `ModelCallFailed` is counted under `calls` only.
 * - Tokens and money are sums of what the calls carried, with the least trusted label; a token source is `scripted` if
 *   any call's was. An absent number stays absent, never zero.
 * - Purpose `question` is left out (AD-21 rule 8). Rows and lists are in append order of their first event.
 */
import { Db } from "@kernel/db/Db";
import { events } from "@kernel/db/schema/record";
import type { Principal } from "@kernel/domain/api/session";
import { eventOf } from "@kernel/domain/events/index";
import { EventId, JobId } from "@kernel/domain/ids";
import type { BudgetStop, CostExport, CostRow, UnreportedCall } from "@kernel/domain/messages/out/exports/cost";
import type { LabelledCount, Money, TokenCount, TrustLabel } from "@kernel/domain/numbers";
import type { MeteredPurpose } from "@kernel/domain/query";
import { type Level, type ModelReference, type Purpose, WorkingDay } from "@kernel/domain/vocabulary";
import { and, asc, eq, gte, inArray, isNotNull, lte, or, type SQL, sql } from "drizzle-orm";
import { alias, QueryBuilder } from "drizzle-orm/pg-core";
import { DateTime, Effect, Schema } from "effect";
import { Pack } from "../pack.js";
import { unavailable } from "../record/errors.js";
import type { PackEvent, StoredEvent } from "../record/projection.js";
import { combineBasis } from "../rules/energy.js";
import { NotVisible } from "./errors.js";

/** The identity a scoring-model call is shown under: it has calls and no runs. */
export const SCORING_MODEL = "scoring model";

/** The event types the export reads. */
export const COST_EVENT_TYPES = [
  "RunStarted",
  "RunEnded",
  "ModelCallStarted",
  "ModelCallMetered",
  "ModelCallFailed",
] as const;

/** The export as the builder sends it: both lists always present. */
export type CostValue = CostExport & {
  readonly budgetStops: ReadonlyArray<BudgetStop>;
  readonly unreportedCalls: ReadonlyArray<UnreportedCall>;
};

/** A range of working days; an absent side is open. */
export interface DayRange {
  readonly fromDay?: number;
  readonly toDay?: number;
}

const CostParams = Schema.Struct({
  fromDay: Schema.optionalKey(WorkingDay),
  toDay: Schema.optionalKey(WorkingDay),
});
const decodeParams = Schema.decodeUnknownEffect(CostParams);

// ── The events, as the fold reads them ──────────────────────────────

interface RunStartedRead {
  readonly _tag: "RunStarted";
  readonly runId: string;
  readonly identity: string;
  readonly level: Level;
  readonly purpose: Purpose;
}
interface RunEndedRead {
  readonly _tag: "RunEnded";
  readonly runId: string;
  readonly ending: { readonly _tag: string };
}
interface CallStartedRead {
  readonly _tag: "ModelCallStarted";
  readonly callId: string;
  readonly runId?: string;
  readonly purpose: Purpose;
  readonly model: ModelReference;
}
interface CallMeteredRead {
  readonly _tag: "ModelCallMetered";
  readonly callId: string;
  readonly inputTokens?: TokenCount;
  readonly outputTokens?: TokenCount;
  readonly cost?: Money;
  readonly providerReported: boolean;
}
interface CallFailedRead {
  readonly _tag: "ModelCallFailed";
  readonly callId: string;
}
type Read = RunStartedRead | RunEndedRead | CallStartedRead | CallMeteredRead | CallFailedRead;

interface Run {
  readonly stored: StoredEvent;
  readonly started: RunStartedRead;
  ended?: { readonly stored: StoredEvent; readonly event: RunEndedRead };
}
interface Call {
  readonly stored: StoredEvent;
  readonly started: CallStartedRead;
  end?: CallMeteredRead | CallFailedRead;
}

// ── Labels ──────────────────────────────────────────────────────────

const TRUST_ORDER: ReadonlyArray<TrustLabel> = ["counted", "reported", "converted", "estimated"];
const leastTrusted = (a: TrustLabel, b: TrustLabel): TrustLabel =>
  TRUST_ORDER.indexOf(a) >= TRUST_ORDER.indexOf(b) ? a : b;

const counted = (value: number): LabelledCount => ({ value, label: "counted" });

const addTokens = (sum: TokenCount | undefined, count: TokenCount | undefined): TokenCount | undefined => {
  if (count === undefined) return sum;
  if (sum === undefined) return count;
  return {
    value: sum.value + count.value,
    label: leastTrusted(sum.label, count.label),
    source: sum.source === "scripted" || count.source === "scripted" ? "scripted" : "provider",
  };
};

/**
 * Sums money of one price-list version: the row key guarantees every cost in a row names the same version. The bases
 * combine (`combineBasis`, story 63): a row that mixes billed and list-price-equivalent money says it includes some.
 */
const addMoney = (sum: Money | undefined, cost: Money | undefined): Money | undefined => {
  if (cost === undefined) return sum;
  if (sum === undefined) return cost;
  const { basis: _basis, ...rest } = sum;
  const basis = combineBasis(sum.basis, cost.basis);
  return {
    ...rest,
    microUsd: sum.microUsd + cost.microUsd,
    label: leastTrusted(sum.label, cost.label),
    ...(basis === undefined ? {} : { basis }),
  };
};

// ── The fold ────────────────────────────────────────────────────────

const inRange = (day: number, range: DayRange): boolean =>
  (range.fromDay === undefined || day >= range.fromDay) && (range.toDay === undefined || day <= range.toDay);

const isMetered = (purpose: Purpose): purpose is MeteredPurpose => purpose !== "question";

interface RowAcc {
  readonly identity: string;
  readonly model: ModelReference;
  readonly level: Level | undefined;
  readonly purpose: MeteredPurpose;
  calls: number;
  runs: number;
  budgetStops: number;
  unreported: number;
  inputTokens: TokenCount | undefined;
  outputTokens: TokenCount | undefined;
  cost: Money | undefined;
}

/** A counted call, with what it is shown under. */
interface Placed {
  readonly call: Call;
  readonly identity: string;
  readonly level: Level | undefined;
  readonly purpose: MeteredPurpose;
  readonly tuple: string;
}

const jobIdOf = (stored: StoredEvent): { readonly jobId?: JobId } =>
  stored.jobId === null ? {} : { jobId: stored.jobId };

/**
 * The cost export of the run and call events `stored` (in append order) over `range`. Pure: other event types are
 * ignored, and a call whose run has no `RunStarted` in `stored` is left out.
 */
export const costOf = (stored: ReadonlyArray<StoredEvent>, range: DayRange = {}): CostValue => {
  const runs = new Map<string, Run>();
  const calls = new Map<string, Call>();
  for (const s of stored) {
    const event = s.event as unknown as Read;
    switch (event._tag) {
      case "RunStarted":
        if (!runs.has(event.runId)) runs.set(event.runId, { stored: s, started: event });
        break;
      case "RunEnded": {
        const run = runs.get(event.runId);
        if (run !== undefined && run.ended === undefined) run.ended = { stored: s, event };
        break;
      }
      case "ModelCallStarted":
        if (!calls.has(event.callId)) calls.set(event.callId, { stored: s, started: event });
        break;
      case "ModelCallMetered":
      case "ModelCallFailed": {
        const call = calls.get(event.callId);
        if (call !== undefined && call.end === undefined) call.end = event;
        break;
      }
    }
  }

  // The counted calls, in append order of their start, with their identity, level and tuple.
  const placed: Array<Placed> = [];
  for (const call of [...calls.values()].sort((a, b) => a.stored.position - b.stored.position)) {
    const { started } = call;
    if (!isMetered(started.purpose) || !inRange(call.stored.workingDay, range)) continue;
    let identity = SCORING_MODEL;
    let level: Level | undefined;
    if (started.runId !== undefined) {
      const run = runs.get(started.runId);
      if (run === undefined) continue;
      identity = run.started.identity;
      level = run.started.level;
    }
    const tuple = JSON.stringify([
      identity,
      started.model.provider,
      started.model.modelId,
      level ?? null,
      started.purpose,
    ]);
    placed.push({ call, identity, level, purpose: started.purpose, tuple });
  }

  const costOfCall = (call: Call): Money | undefined =>
    call.end?._tag === "ModelCallMetered" && call.end.providerReported ? call.end.cost : undefined;

  // First pass: the latest priced version of each tuple.
  const latestVersion = new Map<string, string>();
  for (const p of placed) {
    const cost = costOfCall(p.call);
    if (cost !== undefined) latestVersion.set(p.tuple, cost.priceListVersionId);
  }

  // Second pass: each call to its row.
  const rows = new Map<string, RowAcc>();
  const rowKeyOfCall = new Map<string, string>();
  const unreportedCalls: Array<UnreportedCall> = [];
  for (const p of placed) {
    const { call } = p;
    const cost = costOfCall(call);
    const version = cost?.priceListVersionId ?? latestVersion.get(p.tuple) ?? "";
    const key = `${p.tuple}|${version}`;
    let row = rows.get(key);
    if (row === undefined) {
      row = {
        identity: p.identity,
        model: call.started.model,
        level: p.level,
        purpose: p.purpose,
        calls: 0,
        runs: 0,
        budgetStops: 0,
        unreported: 0,
        inputTokens: undefined,
        outputTokens: undefined,
        cost: undefined,
      };
      rows.set(key, row);
    }
    rowKeyOfCall.set(call.started.callId, key);
    row.calls += 1;
    const end = call.end;
    const unanswered = end === undefined;
    const unreported = unanswered || (end._tag === "ModelCallMetered" && !end.providerReported);
    if (unreported) {
      row.unreported += 1;
      unreportedCalls.push({
        callId: call.started.callId as UnreportedCall["callId"],
        identity: p.identity,
        ...(p.level === undefined ? {} : { level: p.level }),
        purpose: p.purpose,
        model: call.started.model,
        workingDay: call.stored.workingDay,
        at: call.stored.recordedAt,
        ...jobIdOf(call.stored),
        answered: !unanswered,
      });
    } else if (end._tag === "ModelCallMetered") {
      row.inputTokens = addTokens(row.inputTokens, end.inputTokens);
      row.outputTokens = addTokens(row.outputTokens, end.outputTokens);
      row.cost = addMoney(row.cost, cost);
    }
  }

  // The runs in range: each on the row of its last counted call.
  const lastCallOfRun = new Map<string, Placed>();
  for (const p of placed) {
    if (p.call.started.runId !== undefined) lastCallOfRun.set(p.call.started.runId, p);
  }
  const budgetStops: Array<BudgetStop> = [];
  for (const run of [...runs.values()].sort((a, b) => a.stored.position - b.stored.position)) {
    const { started } = run;
    if (!isMetered(started.purpose) || !inRange(run.stored.workingDay, range)) continue;
    const last = lastCallOfRun.get(started.runId);
    const row = last === undefined ? undefined : rows.get(rowKeyOfCall.get(last.call.started.callId) ?? "");
    const ended = run.ended;
    const stopped = ended?.event.ending._tag === "StoppedOnBudget";
    if (row !== undefined) {
      row.runs += 1;
      if (stopped) row.budgetStops += 1;
    }
    if (ended !== undefined && stopped) {
      budgetStops.push({
        runId: started.runId as BudgetStop["runId"],
        identity: started.identity,
        level: started.level,
        purpose: started.purpose,
        ...(last === undefined ? {} : { model: last.call.started.model }),
        workingDay: run.stored.workingDay,
        at: run.stored.recordedAt,
        ...jobIdOf(run.stored),
      });
    }
  }

  return {
    _tag: "cost",
    rows: [...rows.values()].map(
      (row): CostRow => ({
        identity: row.identity,
        model: row.model,
        ...(row.level === undefined ? {} : { level: row.level }),
        purpose: row.purpose,
        calls: counted(row.calls),
        runs: counted(row.runs),
        budgetStops: counted(row.budgetStops),
        unreported: counted(row.unreported),
        ...(row.inputTokens === undefined ? {} : { inputTokens: row.inputTokens }),
        ...(row.outputTokens === undefined ? {} : { outputTokens: row.outputTokens }),
        ...(row.cost === undefined ? {} : { cost: row.cost }),
      }),
    ),
    budgetStops,
    unreportedCalls,
  };
};

// ── The read ────────────────────────────────────────────────────────

const empty = (): CostValue => ({ _tag: "cost", rows: [], budgetStops: [], unreportedCalls: [] });

/** Builds the subqueries; they run inside the one query, never on their own. */
const subquery = new QueryBuilder();
/** The start events the subqueries read: `record.events` under the alias `s`. */
const s = alias(events, "s");

/** `column` within the range: a bound for each side the range names (`TRUE` when it names none). */
const dayCondition = (column: typeof events.workingDay | typeof s.workingDay, range: DayRange): SQL =>
  and(
    range.fromDay === undefined ? undefined : gte(column, range.fromDay),
    range.toDay === undefined ? undefined : lte(column, range.toDay),
  ) ?? sql`TRUE`;

/**
 * The WHERE of the one query. With no range: the five types. With a range: the starts in it; the ends of the calls
 * started in it; the `RunStarted` of a call started in it (so the call has its identity); the `RunEnded` of any of
 * those runs.
 */
const whereOf = (range: DayRange): SQL | undefined => {
  const types = inArray(events.type, [...COST_EVENT_TYPES]);
  if (range.fromDay === undefined && range.toDay === undefined) return types;
  const startRunId = sql<string>`${s.payload}->>'runId'`;
  const callsInRange = subquery
    .select({ callId: s.callId })
    .from(s)
    .where(and(eq(s.type, "ModelCallStarted"), dayCondition(s.workingDay, range)));
  const runsOfCallsInRange = subquery
    .select({ runId: startRunId.as("run_id") })
    .from(s)
    .where(and(eq(s.type, "ModelCallStarted"), isNotNull(startRunId), dayCondition(s.workingDay, range)));
  const runsInRange = subquery
    .select({ runId: startRunId.as("run_id") })
    .from(s)
    .where(and(eq(s.type, "RunStarted"), dayCondition(s.workingDay, range)));
  const runId = sql`${events.payload}->>'runId'`;
  return and(
    types,
    or(
      and(inArray(events.type, ["ModelCallStarted", "RunStarted"]), dayCondition(events.workingDay, range)),
      and(inArray(events.type, ["ModelCallMetered", "ModelCallFailed"]), inArray(events.callId, callsInRange)),
      and(eq(events.type, "RunStarted"), inArray(runId, runsOfCallsInRange)),
      and(eq(events.type, "RunEnded"), or(inArray(runId, runsInRange), inArray(runId, runsOfCallsInRange))),
    ),
  );
};

/** The `cost` export over the range `params` names, for an operator (the Outbox checks the role). */
export const costExport = (_principal: Principal, params?: unknown) =>
  Effect.gen(function* () {
    const range = yield* Effect.mapError(decodeParams(params ?? {}), () => new NotVisible());
    if (range.fromDay !== undefined && range.toDay !== undefined && range.fromDay > range.toDay) return empty();
    const pack = yield* Pack;
    // A documented narrowing: a pack's event Schemas need no services (as in `Record.ts`).
    const decodeEvent = Schema.decodeUnknownEffect(
      Schema.toCodecJson(eventOf(pack)) as unknown as Schema.ConstraintCodec<PackEvent, unknown>,
    );
    const stored = yield* unavailable(
      Effect.gen(function* () {
        const db = yield* Db;
        const rows = yield* db.select().from(events).where(whereOf(range)).orderBy(asc(events.position));
        return yield* Effect.forEach(rows, (row) =>
          Effect.map(
            decodeEvent(row.payload),
            (event): StoredEvent => ({
              id: EventId.make(row.id),
              position: row.position,
              type: row.type,
              jobId: row.jobId === null ? null : JobId.make(row.jobId),
              executionId: row.executionId,
              stepName: row.stepName,
              callId: row.callId,
              workingDay: WorkingDay.make(row.workingDay),
              recordedAt: DateTime.fromDateUnsafe(row.recordedAt),
              event,
            }),
          ),
        );
      }),
    );
    return costOf(stored, range);
  });
