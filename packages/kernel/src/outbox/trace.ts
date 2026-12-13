/**
 * The `trace` export (story 30, REQ-151, AD-9, INV-2): one job's events in append order, one entry per event, for an
 * operator. Each entry names its event by tag and carries the route, the triggers, the runs, the calls with their
 * tokens and labelled cost, the decision and the verdict. No content leaves: no item, input, proposal or extracted
 * field, confidence or user name. A `RunStarted` gives only its budget limit, the one field read from its recorded input.
 * Beside the entries: the job's summary and its energy through the energy rule (story 33).
 *
 * Reads: the job's events (`Record.eventsOfJob`), and for a decided job the rows of its decision day
 * (`jobRowsBetween`, the energy export's own read) for the replay share. A job the record never received is
 * `NotVisible`, as are params that are not `{ jobId }`.
 */
import type { Principal } from "@kernel/domain/api/session";
import type { Trigger } from "@kernel/domain/events/walk";
import { JobId } from "@kernel/domain/ids";
import type {
  PricedSum,
  TraceEnergy,
  TraceSummary,
  traceEntryOf,
  traceExportOf,
} from "@kernel/domain/messages/out/exports/trace";
import type { DomainPack } from "@kernel/domain/pack";
import { Effect, Schema } from "effect";
import { jobRowsBetween } from "../record/energy.js";
import type { StoredEvent } from "../record/projection.js";
import { Record } from "../record/Record.js";
import { energy, type LabelledEnergy, type RecordRow } from "../rules/energy.js";
import { NotVisible } from "./errors.js";

export type TraceEntry = ReturnType<typeof traceEntryOf<DomainPack>>["Type"];
export type TraceExport = ReturnType<typeof traceExportOf<DomainPack>>["Type"];

const TraceParams = Schema.Struct({ jobId: JobId });
const decodeParams = Schema.decodeUnknownEffect(TraceParams);

const metered = new Set(["live", "shadow", "replay"]);

/** The stored hand-off triggers a daily-cap refusal can cause: a failed call. Every other trigger is kept as stored. */
const capCaused = new Set(["CallFailed", "ScoringFailed"]);

/** The fields an entry may copy, as the events carry them. */
interface Fields {
  readonly _tag: string;
  readonly step?: string;
  readonly runId?: string;
  readonly callId?: string;
  readonly identity?: string;
  readonly level?: string;
  readonly purpose?: string;
  readonly trigger?: Trigger;
  readonly probability?: number;
  readonly inputTokens?: unknown;
  readonly outputTokens?: unknown;
  readonly cost?: unknown;
  readonly outcome?: string;
  readonly reason?: string;
  readonly verdict?: string;
  readonly failure?: string;
  readonly by?: { readonly _tag: string; readonly runId?: string; readonly level?: string };
  readonly model?: unknown;
  readonly input?: unknown;
  readonly triggers?: unknown;
  readonly earned?: unknown;
  readonly shadow?: unknown;
  readonly bundleVersionId?: unknown;
  readonly scores?: ReadonlyArray<{ readonly field: string; readonly probability: number }>;
  readonly threshold?: unknown;
  readonly passed?: unknown;
  readonly checks?: unknown;
  readonly judge?: unknown;
  readonly form?: unknown;
  readonly issued?: unknown;
  readonly judged?: unknown;
  readonly submitter?: unknown;
  readonly policyVersionId?: unknown;
  readonly kind?: unknown;
}

/** A value the kernel recorded and applied, labelled `counted`; undefined stays undefined. */
const counted = (value: unknown) => (typeof value === "number" ? { value, label: "counted" } : undefined);

/** The run's budget limit, the one field read from a `RunStarted`'s recorded input: nothing else of it leaves. */
const budgetLimitOf = (input: unknown): number | undefined => {
  if (typeof input !== "object" || input === null) return undefined;
  const limit = (input as { readonly budgetLimit?: unknown }).budgetLimit;
  return typeof limit === "number" && Number.isSafeInteger(limit) && limit >= 0 ? limit : undefined;
};

const pick = <K extends string>(key: K, value: unknown) =>
  value === undefined || value === null ? {} : ({ [key]: value } as { readonly [P in K]: unknown });

/**
 * One entry per stored event, in the order given (append order). A `HandedOff` whose stored trigger is `CallFailed`
 * or `ScoringFailed` carries `DailyCap` only when a daily-cap failure of the job comes before it; a later one (a replay
 * call on an old job carries its id) never changes it, and any other trigger is kept as stored.
 */
export const traceEntriesOf = (stored: ReadonlyArray<StoredEvent>): ReadonlyArray<TraceEntry> => {
  let dailyCap = false;
  return stored.map((s) => {
    const event = s.event as Fields;
    if (event._tag === "ModelCallFailed" && event.failure === "daily-cap") dailyCap = true;
    const ranBy = event._tag === "DecisionIssued" && event.by?._tag === "Run" ? event.by : undefined;
    const trigger =
      event._tag === "HandedOff" && dailyCap && capCaused.has(event.trigger?._tag ?? "")
        ? ({ _tag: "DailyCap" } as Trigger)
        : event._tag === "PassedUp" || event._tag === "HandedOff"
          ? event.trigger
          : undefined;
    const entry = {
      eventId: s.id,
      at: s.recordedAt,
      workingDay: s.workingDay,
      event: event._tag,
      ...pick("step", s.stepName ?? event.step),
      ...pick("runId", event.runId ?? ranBy?.runId),
      ...pick("callId", event.callId),
      ...pick("identity", event.identity),
      ...pick("level", ranBy?.level ?? (event._tag === "DecisionIssued" ? undefined : event.level)),
      ...pick("purpose", event.purpose !== undefined && metered.has(event.purpose) ? event.purpose : undefined),
      ...pick("trigger", trigger),
      ...(event._tag === "IntakeChecked" && event.probability !== undefined
        ? { score: { value: event.probability, label: "counted" } }
        : {}),
      ...(event._tag === "ModelCallMetered"
        ? {
            ...pick("inputTokens", event.inputTokens),
            ...pick("outputTokens", event.outputTokens),
            ...pick("cost", event.cost),
          }
        : {}),
      ...(event._tag === "DecisionIssued"
        ? { ...pick("outcome", event.outcome), ...pick("reason", event.reason) }
        : {}),
      ...(event._tag === "VerdictReceived"
        ? { ...pick("outcome", event.verdict), ...pick("judge", event.judge), ...pick("verdictForm", event.form) }
        : {}),
      ...(event._tag === "ModelCallStarted" ? pick("model", event.model) : {}),
      ...(event._tag === "ModelCallFailed" ? pick("failure", event.failure) : {}),
      ...(event._tag === "RunStarted" ? pick("budgetLimit", counted(budgetLimitOf(event.input))) : {}),
      ...(event._tag === "LevelChosen"
        ? {
            ...pick("triggers", event.triggers),
            ...pick("earned", event.earned),
            ...pick("shadow", event.shadow),
            ...pick("bundleVersionId", event.bundleVersionId),
          }
        : {}),
      ...(event._tag === "IntakeChecked" || event._tag === "FieldChecked"
        ? { ...pick("threshold", counted(event.threshold)), ...pick("passed", event.passed) }
        : {}),
      ...(event._tag === "FieldChecked" && event.scores !== undefined
        ? {
            scores: event.scores.map(({ field, probability }) => ({
              field,
              score: { value: probability, label: "counted" },
            })),
          }
        : {}),
      ...(event._tag === "ReasonChecked" ? { ...pick("checks", event.checks), ...pick("passed", event.passed) } : {}),
      ...(event._tag === "DecisionReversed"
        ? { ...pick("issued", event.issued), ...pick("judged", event.judged) }
        : {}),
    };
    // A documented narrowing: each field is copied from an event its Schema decoded; `checkExport` encodes the whole.
    return entry as unknown as TraceEntry;
  });
};

/** What `JobReceived`, the first `KindDerived` that names a kind and the first `LevelChosen` say of the job. */
export const traceSummaryOf = (stored: ReadonlyArray<StoredEvent>): TraceSummary | undefined => {
  const events = stored.map((s) => s.event as Fields);
  const received = events.find((e) => e._tag === "JobReceived");
  if (received === undefined) return undefined;
  const kind = events.find((e) => e._tag === "KindDerived" && e.kind !== undefined)?.kind;
  const bundleVersionId = events.find((e) => e._tag === "LevelChosen")?.bundleVersionId;
  return {
    ...pick("submitter", received.submitter),
    ...pick("policyVersionId", received.policyVersionId),
    ...pick("kind", kind),
    ...pick("bundleVersionId", bundleVersionId),
  } as TraceSummary;
};

/** A sum as the export carries it; undefined when it names no price list (never shown as zero). */
const pricedOf = (energy: LabelledEnergy): PricedSum | undefined => {
  const [first] = energy.priceListVersionIds;
  if (first === undefined) return undefined;
  return {
    money: {
      microUsd: energy.microUsd,
      label: energy.label,
      priceListVersionId: first,
      ...(energy.basis === undefined ? {} : { basis: energy.basis }),
    },
    ...(energy.priceListVersionIds.length > 1 ? { priceListVersionIds: energy.priceListVersionIds } : {}),
  };
};

/**
 * The job's energy through the energy rule (`energy` of `rules/energy.ts`, story 29), never a second formula. A decided
 * job's replay share depends on the other decisions of its kind on its decision day, so the rule reads the same rows
 * the energy export reads for that day (`jobRowsBetween`); a job without a decision has no replay share, and its own
 * events suffice. `asOf` is the job's latest working day, so every call of the job counts.
 */
export const traceEnergyOf = (jobId: JobId, stored: ReadonlyArray<StoredEvent>) =>
  Effect.gen(function* () {
    const asOf = Math.max(...stored.map((s) => s.workingDay));
    const decided = stored.find((s) => s.event._tag === "DecisionIssued");
    const rows: ReadonlyArray<RecordRow> =
      decided === undefined
        ? stored.map((s) => ({ workingDay: s.workingDay, event: s.event }))
        : yield* jobRowsBetween(decided.workingDay, decided.workingDay);
    const job = energy(rows, jobId, asOf);
    const value: TraceEnergy = {
      ...pick("live", pricedOf(job.live)),
      ...pick("shadow", pricedOf(job.shadow)),
      ...pick("replayShare", pricedOf(job.replayShare)),
      ...pick("total", pricedOf(job.total)),
      unpricedCalls: job.unpricedCalls,
    } as TraceEnergy;
    return value;
  });

/** The `trace` export of the job `params` names, for an operator (the Outbox checks the role). */
export const traceExport = (_principal: Principal, params?: unknown) =>
  Effect.gen(function* () {
    const { jobId } = yield* Effect.mapError(decodeParams(params), () => new NotVisible());
    const record = yield* Record;
    const stored = yield* record.eventsOfJob(jobId);
    const summary = traceSummaryOf(stored);
    if (summary === undefined) return yield* new NotVisible();
    const energyOfJob = yield* traceEnergyOf(jobId, stored);
    const value: TraceExport = {
      _tag: "trace",
      jobId,
      entries: traceEntriesOf(stored),
      summary,
      energy: energyOfJob,
    };
    return value;
  });
