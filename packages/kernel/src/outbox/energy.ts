/**
 * The `energy` export (story 30, REQ-175, AD-9, AD-14, INV-2): energy per decision by working day, kind, level and
 * purpose over a range of working days, with the energy of jobs without a decision, the unallocated replay energy and
 * the calls without a provider report beside the sums, and human minutes per day (`estimated`). The sums come from the
 * read-side fold of `record/energy.ts`, which calls the pure rule `energyOfJobs`.
 *
 * Params `{ fromDay?, toDay? }`: `toDay` defaults to the last working day the record holds (one `max` query),
 * `fromDay` to `toDay`. Params that do not decode are `NotVisible`. At most four queries: the `max`, the jobs' rows,
 * the question rows, the distillation rows.
 *
 * Human minutes: two minutes per `VerdictReceived` of the day, labelled `estimated` (owner decision 2026-12-12).
 *
 * Question cost (story 71, REQ-320, AD-21 rule 8): `perQuestion` holds one row per question received in the range,
 * from its own query (`questionCost.ts`), never from `energyOfJobs`, so a question changes no job's energy. A question
 * call without a provider report is added to `unpricedCalls`; a question with no priced call has no row. A range with
 * questions and no job still returns its question rows.
 *
 * Distillation energy (story 59, REQ-285): one row per kind, from its own query (`distillationCost.ts`), never from
 * `energyOfJobs`; an unpriced distiller call is added to `unpricedCalls`.
 */
import type { Principal } from "@kernel/domain/api/session";
import type { EnergyExport, HumanMinutes } from "@kernel/domain/messages/out/exports/energy";
import { WorkingDay } from "@kernel/domain/vocabulary";
import { Effect, Schema } from "effect";
import { energyBetween, type JobRow, lastRecordedDay, noEnergyBetween } from "../record/energy.js";
import { distillationCostsBetween } from "./distillationCost.js";
import { NotVisible } from "./errors.js";
import { questionCostsBetween } from "./questionCost.js";

/** Minutes finance spends on one verdict: an estimate (assumption 10 of the design). */
export const MINUTES_PER_VERDICT = 2;

const EnergyParams = Schema.Struct({
  fromDay: Schema.optionalKey(WorkingDay),
  toDay: Schema.optionalKey(WorkingDay),
});
const decodeParams = Schema.decodeUnknownEffect(EnergyParams);

/** Human minutes per working day of `VerdictReceived` in `[fromDay, toDay]`, in day order. Pure. */
export const humanMinutesOf = (
  rows: ReadonlyArray<JobRow>,
  fromDay: number,
  toDay: number,
): ReadonlyArray<HumanMinutes> => {
  const verdicts = new Map<number, number>();
  for (const row of rows) {
    if (row.event._tag !== "VerdictReceived" || row.workingDay < fromDay || row.workingDay > toDay) continue;
    verdicts.set(row.workingDay, (verdicts.get(row.workingDay) ?? 0) + 1);
  }
  return [...verdicts.entries()]
    .sort(([a], [b]) => a - b)
    .map(([day, count]) => ({
      workingDay: WorkingDay.make(day),
      minutes: { value: count * MINUTES_PER_VERDICT, label: "estimated" },
    }));
};

const empty = (): EnergyExport => ({
  _tag: "energy",
  ...noEnergyBetween,
  humanMinutes: [],
  perQuestion: [],
  distillation: [],
});

/** The `energy` export over the range `params` names, for an operator (the Outbox checks the role). */
export const energyExport = (_principal: Principal, params?: unknown) =>
  Effect.gen(function* () {
    const range = yield* Effect.mapError(decodeParams(params ?? {}), () => new NotVisible());
    const toDay = range.toDay ?? (yield* lastRecordedDay);
    if (toDay === undefined) return empty();
    const fromDay = range.fromDay ?? toDay;
    if (fromDay > toDay) return empty();
    const { rows, ...sums } = yield* energyBetween(fromDay, toDay);
    const questions = yield* questionCostsBetween(fromDay, toDay);
    const distilled = yield* distillationCostsBetween(fromDay, toDay);
    const value: EnergyExport = {
      _tag: "energy",
      ...sums,
      unpricedCalls: {
        value: sums.unpricedCalls.value + questions.unpricedCalls + distilled.unpricedCalls,
        label: "counted",
      },
      humanMinutes: humanMinutesOf(rows, fromDay, toDay),
      perQuestion: questions.perQuestion,
      distillation: distilled.distillation,
    };
    return value;
  });
