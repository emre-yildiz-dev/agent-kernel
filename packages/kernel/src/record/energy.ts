/**
 * The energy projection, read side (story 30, REQ-175, INV-9, INV-14): the record folded at read through the pure rule
 * `energyOfJobs` of `rules/energy.ts` (called, never copied), bounded by a range of working days, and grouped for the
 * `energy` export. `projection.energy` stays unfilled: it has no column for a label or a price list (INV-9).
 *
 * - `energyRowsOf(rows, fromDay, toDay)`: pure. Rows in append order; rows after `toDay` are ignored.
 * - `energyBetween(fromDay, toDay)`: ONE query reads every event of every job that has an event in the range, in
 *   append order, and hands them to `energyRowsOf`.
 *
 * Why the bounded read is complete: a day in the range holds its decisions, the replay calls of that day (they carry
 * the replayed job's id) and its verdicts, so every job they name is loaded with all its events (calls of earlier
 * days, `KindDerived`). A group of a day before the range may be partial; the day filter drops it.
 *
 * Grouping:
 * - A decided job's row key is the `DecisionIssued` day, the job's first `KindDerived` kind (if any), and its level:
 *   the decision's own for a run, else the job's `LevelChosen` level, else none. Purpose `live` counts the decision
 *   when its live sum names a price list; `shadow` when the job made a shadow call; `replay` when its replay share is
 *   not zero.
 * - Every decision in the range is counted once: a decision whose live sum names no price list (no call at all, as a
 *   duplicate rejected by rule, or only calls without a provider report) is counted in `decisionsWithoutEnergy`, under
 *   the same day, kind and level, and not under `live`.
 * - A job with energy and no decision as of `toDay` is in `withoutDecision`, keyed by its `HandedOff` day, else (a job
 *   still open) the working day of its latest event as of `toDay`, so an open job's calls in the range are never
 *   dropped; its kind and the purpose; `jobs` counts it.
 * - A row's `Money` names the first price list of its sum and the row lists them all in `priceListVersionIds` when
 *   there are several. A row whose sum names no list (every call unpriced) is not emitted: its calls are counted in
 *   `unpricedCalls`, with the unpriced live and shadow calls of every job shown and the unpriced replay calls metered
 *   in the range (started in it, when never metered).
 *
 * The export is a snapshot as of `toDay`. An open job's energy is shown under `withoutDecision` on the day of its latest
 * event; once the job is decided, a range that holds the decision shows that energy in the decision's rows instead. Two
 * ranges read at different times may therefore both show the same open job's energy, each as of its own `toDay`.
 *
 * @module
 */
import { Db } from "@kernel/db/Db";
import { events } from "@kernel/db/schema/record";
import type {
  DecisionsWithoutEnergy,
  EnergyPerDecision,
  EnergyWithoutDecision,
  UnallocatedReplay,
} from "@kernel/domain/messages/out/exports/energy";
import type { LabelledCount, Money } from "@kernel/domain/numbers";
import type { Kind, Level, Purpose, WorkingDay } from "@kernel/domain/vocabulary";
import { and, asc, between, inArray, isNotNull, max } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Effect } from "effect";
import { addEnergy, energyOfJobs, type LabelledEnergy, type RecordRow } from "../rules/energy.js";
import { unavailable } from "./errors.js";

/** One row of the record as the read hands it: its working day, its job column and its event. */
export interface JobRow extends RecordRow {
  readonly jobId: string | null;
}

/** The `energy` export's sums over a range of working days. */
export interface EnergyBetween {
  readonly perDecision: ReadonlyArray<EnergyPerDecision>;
  readonly withoutDecision: ReadonlyArray<EnergyWithoutDecision>;
  readonly unallocatedReplay: ReadonlyArray<UnallocatedReplay>;
  readonly decisionsWithoutEnergy: ReadonlyArray<DecisionsWithoutEnergy>;
  readonly unpricedCalls: LabelledCount;
}

// ── The events read, narrowed by tag ─────────────────────────────────

interface Event {
  readonly _tag: string;
}

interface CallStarted extends Event {
  readonly callId: string;
  readonly subject: { readonly _tag: string; readonly jobId?: string };
  readonly purpose: Purpose;
}

interface CallMetered extends Event {
  readonly callId: string;
  readonly cost?: unknown;
  readonly providerReported: boolean;
}

interface Issued extends Event {
  readonly by: { readonly _tag: string; readonly level?: Level };
}

/** What the grouping reads of one job, as of `toDay`. */
interface JobFacts {
  /** The working day of the job's latest event as of `toDay`. */
  lastDay?: number;
  kind?: Kind;
  chosenLevel?: Level;
  decision?: { readonly workingDay: number; readonly level: Level | undefined };
  handedOffDay?: number;
  shadowCall: boolean;
}

const counted = (value: number): LabelledCount => ({ value, label: "counted" });

/** A priced sum as `Money` and, when it spans several lists, all of them; undefined when it names no list. */
const moneyOf = (
  energy: LabelledEnergy,
):
  | { readonly energy: Money; readonly priceListVersionIds?: ReadonlyArray<Money["priceListVersionId"]> }
  | undefined => {
  const [first] = energy.priceListVersionIds;
  if (first === undefined) return undefined;
  const money: Money = {
    microUsd: energy.microUsd,
    label: energy.label,
    priceListVersionId: first,
    ...(energy.basis === undefined ? {} : { basis: energy.basis }),
  };
  return energy.priceListVersionIds.length > 1
    ? { energy: money, priceListVersionIds: energy.priceListVersionIds }
    : { energy: money };
};

interface Group<K> {
  readonly key: K;
  count: number;
  energy: LabelledEnergy;
}

/** Groups in first-seen order under a string key. */
const grouper = <K>() => {
  const groups = new Map<string, Group<K>>();
  return {
    add: (id: string, key: K, energy: LabelledEnergy) => {
      const group = groups.get(id);
      if (group === undefined) groups.set(id, { key, count: 1, energy });
      else {
        group.count += 1;
        group.energy = addEnergy(group.energy, energy);
      }
    },
    values: () => [...groups.values()],
  };
};

const idOf = (...parts: ReadonlyArray<string | number | undefined>) => JSON.stringify(parts);

/** The job a row belongs to: its column, else the event's job, else its subject's when that is a job. */
const jobOfRow = (row: JobRow): string | undefined => {
  if (row.jobId !== null) return row.jobId;
  const event = row.event as { readonly jobId?: unknown; readonly subject?: { _tag?: unknown; jobId?: unknown } };
  if (typeof event.jobId === "string") return event.jobId;
  return event.subject?._tag === "Job" && typeof event.subject.jobId === "string" ? event.subject.jobId : undefined;
};

/** Groups the record's rows for the `energy` export over `[fromDay, toDay]`. Pure. */
export const energyRowsOf = (rows: ReadonlyArray<JobRow>, fromDay: number, toDay: number): EnergyBetween => {
  const folded = energyOfJobs(rows, toDay);
  const inRange = (day: number) => day >= fromDay && day <= toDay;

  const facts = new Map<string, JobFacts>();
  const factsOf = (jobId: string): JobFacts => {
    let entry = facts.get(jobId);
    if (entry === undefined) {
      entry = { shadowCall: false };
      facts.set(jobId, entry);
    }
    return entry;
  };
  const metered = new Map<string, CallMetered & { readonly workingDay: number }>();
  const replayStarts: Array<{ readonly workingDay: number; readonly callId: string }> = [];

  for (const row of rows) {
    if (row.workingDay > toDay) continue;
    const event = row.event;
    const rowJob = jobOfRow(row);
    if (rowJob !== undefined) {
      const job = factsOf(rowJob);
      job.lastDay = Math.max(job.lastDay ?? row.workingDay, row.workingDay);
    }
    if (event._tag === "ModelCallMetered") {
      const call = event as CallMetered;
      metered.set(call.callId, { ...call, workingDay: row.workingDay });
      continue;
    }
    if (event._tag === "ModelCallStarted") {
      const call = event as CallStarted;
      if (call.subject._tag !== "Job" || call.subject.jobId === undefined) continue;
      if (call.purpose === "shadow") factsOf(call.subject.jobId).shadowCall = true;
      if (call.purpose === "replay") replayStarts.push({ workingDay: row.workingDay, callId: call.callId });
      continue;
    }
    if (rowJob === undefined) continue;
    const job = factsOf(rowJob);
    switch (event._tag) {
      case "KindDerived": {
        const kind = (event as { readonly kind?: Kind }).kind;
        if (kind !== undefined) job.kind ??= kind;
        break;
      }
      case "LevelChosen": {
        const level = (event as Event & { readonly level?: Level }).level;
        if (level !== undefined) job.chosenLevel ??= level;
        break;
      }
      case "DecisionIssued": {
        const by = (event as Issued).by;
        job.decision ??= { workingDay: row.workingDay, level: by._tag === "Run" ? by.level : undefined };
        break;
      }
      case "HandedOff":
        job.handedOffDay ??= row.workingDay;
        break;
    }
  }

  type DecisionKey = { readonly workingDay: number; readonly kind?: Kind; readonly level?: Level; purpose: Purpose };
  type JobKey = { readonly workingDay: number; readonly kind?: Kind; purpose: Purpose };
  type NoEnergyKey = { readonly workingDay: number; readonly kind?: Kind; readonly level?: Level };
  const decided = grouper<DecisionKey>();
  const undecided = grouper<JobKey>();
  const withoutEnergy = grouper<NoEnergyKey>();
  let unpriced = 0;

  for (const [jobId, energy] of folded.jobs) {
    const job = facts.get(jobId) ?? { shadowCall: false };
    const kind = job.kind === undefined ? {} : { kind: job.kind };
    if (job.decision !== undefined) {
      if (!inRange(job.decision.workingDay)) continue;
      unpriced += energy.unpricedCalls.value;
      const level = job.decision.level ?? job.chosenLevel;
      const base = { workingDay: job.decision.workingDay, ...kind, ...(level === undefined ? {} : { level }) };
      const add = (purpose: Purpose, part: LabelledEnergy) =>
        decided.add(idOf(base.workingDay, job.kind, level, purpose), { ...base, purpose }, part);
      // Every decision is counted once: under `live` when its live sum is priced, else without energy.
      if (energy.live.priceListVersionIds.length > 0) add("live", energy.live);
      else withoutEnergy.add(idOf(base.workingDay, job.kind, level), base, energy.live);
      if (job.shadowCall) add("shadow", energy.shadow);
      if (energy.replayShare.microUsd > 0) add("replay", energy.replayShare);
    } else {
      const day = job.handedOffDay ?? job.lastDay;
      if (day === undefined || !inRange(day)) continue;
      unpriced += energy.unpricedCalls.value;
      const add = (purpose: Purpose, part: LabelledEnergy) =>
        undecided.add(idOf(day, job.kind, purpose), { workingDay: day, ...kind, purpose }, part);
      add("live", energy.live);
      if (job.shadowCall) add("shadow", energy.shadow);
    }
  }

  // An unpriced replay call (energyOfJobs counts it without a day) falls on the day it was metered, as a priced one's
  // energy does; on the day it started only when it was never metered (as of `toDay`).
  for (const start of replayStarts) {
    const meter = metered.get(start.callId);
    if (meter !== undefined && meter.providerReported === true && meter.cost !== undefined) continue;
    if (inRange(meter?.workingDay ?? start.workingDay)) unpriced += 1;
  }

  const perDecision = decided.values().flatMap(({ key, count, energy }): Array<EnergyPerDecision> => {
    const money = moneyOf(energy);
    return money === undefined
      ? []
      : [
          {
            ...key,
            workingDay: key.workingDay as WorkingDay,
            decisions: counted(count),
            ...money,
          } as EnergyPerDecision,
        ];
  });
  const withoutDecision = undecided.values().flatMap(({ key, count, energy }): Array<EnergyWithoutDecision> => {
    const money = moneyOf(energy);
    return money === undefined
      ? []
      : [{ ...key, workingDay: key.workingDay as WorkingDay, jobs: counted(count), ...money } as EnergyWithoutDecision];
  });
  const unallocatedReplay = folded.unallocatedReplay.flatMap((group): Array<UnallocatedReplay> => {
    const money = moneyOf(group.energy);
    if (!inRange(group.workingDay) || money === undefined) return [];
    return [
      {
        workingDay: group.workingDay as WorkingDay,
        ...(group.kind === undefined ? {} : { kind: group.kind }),
        ...money,
      },
    ];
  });

  const decisionsWithoutEnergy = withoutEnergy
    .values()
    .map(
      ({ key, count }): DecisionsWithoutEnergy =>
        ({ ...key, workingDay: key.workingDay as WorkingDay, decisions: counted(count) }) as DecisionsWithoutEnergy,
    );

  return { perDecision, withoutDecision, unallocatedReplay, decisionsWithoutEnergy, unpricedCalls: counted(unpriced) };
};

const inRangeEvents = alias(events, "in_range");

/** Every event of every job with an event in `[fromDay, toDay]`, in append order. One query (with its subquery). */
export const jobRowsBetween = (fromDay: number, toDay: number) =>
  unavailable(
    Effect.gen(function* () {
      const db = yield* Db;
      const read = yield* db
        .select({ workingDay: events.workingDay, jobId: events.jobId, payload: events.payload })
        .from(events)
        .where(
          inArray(
            events.jobId,
            db
              .select({ jobId: inRangeEvents.jobId })
              .from(inRangeEvents)
              .where(and(between(inRangeEvents.workingDay, fromDay, toDay), isNotNull(inRangeEvents.jobId))),
          ),
        )
        .orderBy(asc(events.position));
      return read.map(
        (row): JobRow => ({ workingDay: row.workingDay, jobId: row.jobId, event: row.payload as { _tag: string } }),
      );
    }),
  );

/** The energy projection over `[fromDay, toDay]`, and the rows it was folded from. One query. */
export const energyBetween = (fromDay: number, toDay: number) =>
  Effect.map(jobRowsBetween(fromDay, toDay), (rows) => ({ ...energyRowsOf(rows, fromDay, toDay), rows }));

/** The last working day the record holds an event on, or undefined for an empty record. One query. */
export const lastRecordedDay = unavailable(
  Effect.gen(function* () {
    const db = yield* Db;
    const [row] = yield* db.select({ day: max(events.workingDay) }).from(events);
    return row?.day ?? undefined;
  }),
);

/** The empty sums. */
export const noEnergyBetween: EnergyBetween = {
  perDecision: [],
  withoutDecision: [],
  unallocatedReplay: [],
  decisionsWithoutEnergy: [],
  unpricedCalls: counted(0),
};
