/**
 * The `cost` export (story 18, capability map 5; filled by story 42): calls and runs by identity, model and provider,
 * with tokens, money and its price-list version, budget stops, and calls without a provider report.
 *
 * An absent number is absent, never zero (AD-9): a row whose calls carried no token count has no tokens, and a row
 * whose calls carried no cost has no `cost` and names no price list. The two lists (REQ-177) are optional in the
 * Schema so that a value written before story 42 still decodes; the builder always sends them.
 */
import { Schema } from "effect";
import { CallId, JobId, RunId } from "../../../ids.js";
import { LabelledCount, Money, TokenCount } from "../../../numbers.js";
import { MeteredPurpose } from "../../../query.js";
import { IdentityName, Level, ModelReference, WorkingDay } from "../../../vocabulary.js";

export const CostRow = Schema.Struct({
  identity: IdentityName,
  /** The provider and the model id. */
  model: ModelReference,
  level: Schema.optionalKey(Level),
  purpose: MeteredPurpose,
  calls: LabelledCount,
  runs: LabelledCount,
  budgetStops: LabelledCount,
  /** Calls with no provider report. */
  unreported: LabelledCount,
  inputTokens: Schema.optionalKey(TokenCount),
  outputTokens: Schema.optionalKey(TokenCount),
  cost: Schema.optionalKey(Money),
});
export type CostRow = typeof CostRow.Type;

/** A run the gateway stopped on its budget (INV-8). The working day and time are its start's. */
export const BudgetStop = Schema.Struct({
  runId: RunId,
  identity: IdentityName,
  level: Level,
  purpose: MeteredPurpose,
  /** The model of the run's last call; a run with no call has none. */
  model: Schema.optionalKey(ModelReference),
  workingDay: WorkingDay,
  at: Schema.DateTimeUtc,
  jobId: Schema.optionalKey(JobId),
});
export type BudgetStop = typeof BudgetStop.Type;

/**
 * A call without a provider report (AD-7): `answered` false for a call with no end event, true for an answer that
 * carried no usage. The working day and time are its start's.
 */
export const UnreportedCall = Schema.Struct({
  callId: CallId,
  identity: IdentityName,
  level: Schema.optionalKey(Level),
  purpose: MeteredPurpose,
  model: ModelReference,
  workingDay: WorkingDay,
  at: Schema.DateTimeUtc,
  jobId: Schema.optionalKey(JobId),
  answered: Schema.Boolean,
});
export type UnreportedCall = typeof UnreportedCall.Type;

export const CostExport = Schema.TaggedStruct("cost", {
  rows: Schema.Array(CostRow),
  budgetStops: Schema.optionalKey(Schema.Array(BudgetStop)),
  unreportedCalls: Schema.optionalKey(Schema.Array(UnreportedCall)),
});
export type CostExport = typeof CostExport.Type;
