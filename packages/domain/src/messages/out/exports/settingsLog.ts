/**
 * The `settingsLog` export (story 18, capability map 7): current settings, their change log with who, when and why,
 * and the bundle versions with their model. Story 74 adds `models`: the teacher's, the scoring model's and the analyst's
 * references, each typed, with the model's own maximum output from the current price list when it prices the reference
 * (labelled `reported`: the provider's published figure, AD-8, AD-9). Story 60 adds `suggestedBudgets` (REQ-231): per
 * identity, three times the median metered run as a suggested run budget, labelled `estimated`, with the number of
 * runs it is taken from, labelled `counted`. An identity with no metered run is not listed: never a zero. A suggestion
 * changes nothing; only an operator change applies it. Story 41 adds `policy` (REQ-545): the current policy version's
 * number (its rank among the stored versions) and the hash of its content, so a client can tell whether its own
 * policy is the current one without reading the text. Absent until a `PolicyVersion` is stored.
 */
import { Schema } from "effect";
import { BundleVersionId, MemoryVersionId, OperatorChangeId, UserId } from "../../../ids.js";
import { LabelledCount, TrustLabel } from "../../../numbers.js";
import { Actor, IdentityName, ModelReference, Provider, WorkingDay } from "../../../vocabulary.js";

export const CurrentSetting = Schema.Struct({ setting: Schema.NonEmptyString, value: Schema.Json });
export type CurrentSetting = typeof CurrentSetting.Type;

export const SettingChange = Schema.Struct({
  changeId: OperatorChangeId,
  setting: Schema.NonEmptyString,
  value: Schema.Json,
  who: Actor,
  why: Schema.NonEmptyString,
  at: Schema.DateTimeUtc,
  workingDay: WorkingDay,
  state: Schema.Literals(["proposed", "confirmed", "applied"]),
  confirmer: Schema.optionalKey(UserId),
  /** Story 62: the display name of `who` when it is a user; absent for `bootstrap` and for an id no user has. */
  whoName: Schema.optionalKey(Schema.NonEmptyString),
  /** Story 62: the display name of `confirmer`, on the same terms. */
  confirmerName: Schema.optionalKey(Schema.NonEmptyString),
});
export type SettingChange = typeof SettingChange.Type;

export const BundleListing = Schema.Struct({
  bundleVersionId: BundleVersionId,
  model: ModelReference,
  memoryVersionId: MemoryVersionId,
  at: Schema.DateTimeUtc,
});
export type BundleListing = typeof BundleListing.Type;

/** A model reference that is a setting, with its maximum output when the current price list prices it. */
export const ModelListing = Schema.Struct({
  provider: Provider,
  modelId: Schema.NonEmptyString,
  maxOutputTokens: Schema.optionalKey(LabelledCount),
});
export type ModelListing = typeof ModelListing.Type;

/** A suggested run budget: three times the median metered run of one identity, from `runs` runs. */
export const SuggestedBudget = Schema.Struct({
  identity: IdentityName,
  microUsd: LabelledCount,
  runs: LabelledCount,
});
export type SuggestedBudget = typeof SuggestedBudget.Type;

/** A content hash: 64 lower-case hex digits. */
const Sha256Hex = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));

/**
 * The current policy version: `number` is its rank among the stored versions (1 for the first), counted, so it
 * carries its label as every number of an export does (REQ-033); `hash` the SHA-256, lower hex, of the UTF-8 of
 * `canonicalJson` of the policy's JSON encoding.
 */
export const PolicyListing = Schema.Struct({
  number: Schema.Struct({ value: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)), label: TrustLabel }),
  hash: Sha256Hex,
});
export type PolicyListing = typeof PolicyListing.Type;

/**
 * JSON text with every object's keys sorted, recursively; arrays keep their order. Two encodings of the same value
 * give the same text whatever order their keys were stored in (a `jsonb` column reorders them). A key whose value is
 * `undefined` is left out, as `JSON.stringify` does.
 */
export const canonicalJson = (value: unknown): string => {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value))
    return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(",")}]`;
  const record = value as { readonly [key: string]: unknown };
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
};

export const SettingsLogExport = Schema.TaggedStruct("settingsLog", {
  current: Schema.Array(CurrentSetting),
  changes: Schema.Array(SettingChange),
  bundles: Schema.Array(BundleListing),
  models: Schema.Struct({ teacher: ModelListing, scoring: ModelListing, analyst: ModelListing }),
  suggestedBudgets: Schema.optionalKey(Schema.Array(SuggestedBudget)),
  policy: Schema.optionalKey(PolicyListing),
});
export type SettingsLogExport = typeof SettingsLogExport.Type;
