/**
 * Settings events (story 4; written by story 23). Current settings are the fold of applied operator changes (AD-13).
 */
import { Schema } from "effect";
import { OperatorChangeId, UserId } from "../ids.js";
import { Actor, WorkingDay } from "../vocabulary.js";

export const OperatorChangeProposed = Schema.TaggedStruct("OperatorChangeProposed", {
  changeId: OperatorChangeId,
  setting: Schema.NonEmptyString,
  value: Schema.Json,
  who: Actor,
  why: Schema.NonEmptyString,
});
export type OperatorChangeProposed = typeof OperatorChangeProposed.Type;

export const OperatorChangeConfirmed = Schema.TaggedStruct("OperatorChangeConfirmed", {
  changeId: OperatorChangeId,
  confirmer: UserId,
  why: Schema.NonEmptyString,
});
export type OperatorChangeConfirmed = typeof OperatorChangeConfirmed.Type;

export const OperatorChangeApplied = Schema.TaggedStruct("OperatorChangeApplied", {
  changeId: OperatorChangeId,
  setting: Schema.NonEmptyString,
  value: Schema.Json,
});
export type OperatorChangeApplied = typeof OperatorChangeApplied.Type;

/** Simulation mode only. */
export const WorkingDayAdvanced = Schema.TaggedStruct("WorkingDayAdvanced", { workingDay: WorkingDay, by: UserId });
export type WorkingDayAdvanced = typeof WorkingDayAdvanced.Type;

export const settingsEvents = [
  OperatorChangeProposed,
  OperatorChangeConfirmed,
  OperatorChangeApplied,
  WorkingDayAdvanced,
] as const;
