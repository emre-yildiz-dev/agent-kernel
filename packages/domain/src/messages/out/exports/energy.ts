/**
 * The `energy` export (story 18, capability map 4): energy per decision by working day, kind, level and purpose; human
 * minutes beside it; the cost of each question, which is no part of energy per decision (AD-21 rule 8); and
 * distillation energy per kind. Every number carries its label.
 */
import { Schema } from "effect";
import { PriceListVersionId, QuestionId } from "../../../ids.js";
import { LabelledCount, Money } from "../../../numbers.js";
import { MeteredPurpose } from "../../../query.js";
import { Kind, Level, WorkingDay } from "../../../vocabulary.js";

/**
 * The price lists a sum was priced from, when there are several: `energy.priceListVersionId` names the first (story 30).
 */
const priceListVersionIds = Schema.optionalKey(Schema.Array(PriceListVersionId));

/** A row of decisions. No `level` for a decision issued by a rule before any level was chosen (story 30). */
export const EnergyPerDecision = Schema.Struct({
  workingDay: WorkingDay,
  kind: Schema.optionalKey(Kind),
  level: Schema.optionalKey(Level),
  purpose: MeteredPurpose,
  decisions: LabelledCount,
  energy: Money,
  priceListVersionIds,
});
export type EnergyPerDecision = typeof EnergyPerDecision.Type;

export const HumanMinutes = Schema.Struct({ workingDay: WorkingDay, minutes: LabelledCount });
export type HumanMinutes = typeof HumanMinutes.Type;

/**
 * The cost of one question, all its calls (purpose `question`) in one row (story 71): `workingDay` is the day of its
 * `QuestionReceived`; `priceListVersionIds` lists the price lists when there are several (`cost.priceListVersionId`
 * names the first).
 */
export const QuestionCost = Schema.Struct({
  questionId: QuestionId,
  cost: Money,
  workingDay: Schema.optionalKey(WorkingDay),
  priceListVersionIds,
});
export type QuestionCost = typeof QuestionCost.Type;

export const DistillationEnergy = Schema.Struct({ kind: Kind, energy: Money });
export type DistillationEnergy = typeof DistillationEnergy.Type;

/**
 * Energy of jobs that got no decision (a hand-off, or a job still open), keyed by the day of the hand-off, else the
 * day of the open job's latest event (story 30): shown beside the sums, never dropped.
 */
export const EnergyWithoutDecision = Schema.Struct({
  workingDay: WorkingDay,
  kind: Schema.optionalKey(Kind),
  purpose: MeteredPurpose,
  jobs: LabelledCount,
  energy: Money,
  priceListVersionIds,
});
export type EnergyWithoutDecision = typeof EnergyWithoutDecision.Type;

/** A working day's replay energy for a kind that had no decision that day (REQ-150): shown, never dropped. */
export const UnallocatedReplay = Schema.Struct({
  workingDay: WorkingDay,
  kind: Schema.optionalKey(Kind),
  energy: Money,
  priceListVersionIds,
});
export type UnallocatedReplay = typeof UnallocatedReplay.Type;

/**
 * Decisions whose live sum names no price list (no call at all, as a duplicate decided by rule, or only calls without
 * a provider report), keyed as `EnergyPerDecision` without a purpose (story 30): counted here and not under `live`,
 * so every decision of the range is counted once.
 */
export const DecisionsWithoutEnergy = Schema.Struct({
  workingDay: WorkingDay,
  kind: Schema.optionalKey(Kind),
  level: Schema.optionalKey(Level),
  decisions: LabelledCount,
});
export type DecisionsWithoutEnergy = typeof DecisionsWithoutEnergy.Type;

export const EnergyExport = Schema.TaggedStruct("energy", {
  perDecision: Schema.Array(EnergyPerDecision),
  withoutDecision: Schema.optionalKey(Schema.Array(EnergyWithoutDecision)),
  unallocatedReplay: Schema.optionalKey(Schema.Array(UnallocatedReplay)),
  decisionsWithoutEnergy: Schema.optionalKey(Schema.Array(DecisionsWithoutEnergy)),
  /** Calls without a provider report, counted beside the sums and in none of them (AD-7). */
  unpricedCalls: Schema.optionalKey(LabelledCount),
  humanMinutes: Schema.Array(HumanMinutes),
  perQuestion: Schema.Array(QuestionCost),
  distillation: Schema.Array(DistillationEnergy),
});
export type EnergyExport = typeof EnergyExport.Type;
