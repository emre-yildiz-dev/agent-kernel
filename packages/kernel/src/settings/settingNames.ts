/**
 * The names the operator-change store knows (story 23, AD-10, AD-13, AD-15): every key of `SettingValues`, and the
 * reserved names outside it.
 *
 * - `mode`: `live` or `simulation`, applied once for the database's whole life.
 * - `anchorDate`: the YYYY-MM-DD date of working day 1 (`@kernel/domain/workingDay`), applied once for the database's
 *   whole life. The bootstrap (story 73) sets it: the bootstrap's Istanbul date in live mode, a chosen date in
 *   simulation.
 * - `workingDay`: the simulated working day. Calendar reads it; its writer is the day-advance story, not this store.
 * - `teacherModel`, `scoringModel`, `analystModel`: the model references that are settings (AD-10).
 * - `policy`: the policy content, read with the pack's policy Schema. Only the bootstrap proposes it
 *   (`seedOnlySettingNames`); later versions come as `PolicyVersion` messages (story 36).
 * - `priceList`: the price list, keyed by model reference (story 73, REQ-474). Its apply stores a new
 *   `settings.price_lists` version, which the gateway's `PriceLists` serves.
 *
 * Two more names are not setting names: `bundle` (a bundle version's content, written by the bootstrap for version 1
 * and by a `PublishBundle` for every later one, story 48) and `user` (a seeded user's name and role, never a password,
 * written by the bootstrap only). The store refuses to propose them, and `Settings.values` ignores them.
 *
 * A reserved name declares `never-loosens`, so one operator applies its change.
 */

import { CalendarDate, Mode } from "@kernel/domain/messages/out/exports/session";
import type { DomainPack } from "@kernel/domain/pack";
import { ModelReference, WorkingDay } from "@kernel/domain/vocabulary";
import { Schema } from "effect";
import { Price } from "../gateway/priceList.js";
import type { SettingDeclaration } from "../rules/loosens.js";
import { settingDirections } from "./directions.js";
import { goldenSetOf, SettingValues } from "./SettingValues.js";

export const reservedSettingNames = [
  "mode",
  "anchorDate",
  "workingDay",
  "teacherModel",
  "scoringModel",
  "analystModel",
  "policy",
  "priceList",
] as const;
export type ReservedSettingName = (typeof reservedSettingNames)[number];

/** Operator-change names only the bootstrap and bundle publication write. `isSettingName` accepts neither. */
export const bootstrapOnlySettingNames = ["bundle", "user"] as const;
export type BootstrapOnlySettingName = (typeof bootstrapOnlySettingNames)[number];

/** A key of `SettingValues`. */
export type ValueName = keyof SettingValues;

/** Every name the store knows. */
export type SettingName = ValueName | ReservedSettingName;

export const isValueName = (name: string): name is ValueName => Object.hasOwn(SettingValues.fields, name);

export const isReservedName = (name: string): name is ReservedSettingName =>
  (reservedSettingNames as ReadonlyArray<string>).includes(name);

export const isSettingName = (name: string): name is SettingName => isValueName(name) || isReservedName(name);

/**
 * Reserved settings only the bootstrap may propose (story 36, INV-13): the bootstrap seeds `policy` as an operator
 * change (REQ-270); every later policy comes in a `PolicyVersion` message, its one writer, so a person's `policy`
 * proposal is refused as `UnknownSetting`.
 */
export const seedOnlySettingNames: ReadonlyArray<ReservedSettingName> = ["policy"];

/** The settings fixed for the database's life after their first applied change. */
export const fixedSettingNames: ReadonlyArray<ReservedSettingName> = ["mode", "anchorDate"];

/** The value of a `priceList` change: at most one price per model reference. */
export const PriceListValue = Schema.Array(Price).check(
  Schema.makeFilter(
    (prices) =>
      new Set(prices.map((price) => `${price.provider}:${price.modelId}`)).size === prices.length ||
      "one price per model reference",
    { expected: "one price per model reference" },
  ),
);

const noDirection: SettingDeclaration = { direction: "never-loosens" };

/** The direction a setting declares to `loosens`, or undefined for a name the store does not know. */
export const declarationOf = (name: string): SettingDeclaration | undefined =>
  isValueName(name) ? settingDirections[name] : isReservedName(name) ? noDirection : undefined;

/** A setting value's JSON codec: decodes the stored or proposed JSON and encodes a value back to it. */
export type SettingCodec = Schema.ConstraintCodec<unknown, unknown>;

const codecOf = (schema: Schema.Top): SettingCodec =>
  // A documented narrowing: setting Schemas need no services, and the value is a free JSON value.
  Schema.toCodecJson(schema) as unknown as SettingCodec;

/** The Schema a setting's value must pass, as a JSON codec. `policy` is the pack's policy Schema. */
export const settingCodecOf = (pack: DomainPack, name: SettingName): SettingCodec => {
  if (name === "goldenSet") return codecOf(goldenSetOf(pack));
  if (isValueName(name)) return codecOf(SettingValues.fields[name]);
  switch (name) {
    case "mode":
      return codecOf(Mode);
    case "anchorDate":
      return codecOf(CalendarDate);
    case "workingDay":
      return codecOf(WorkingDay);
    case "teacherModel":
    case "scoringModel":
    case "analystModel":
      return codecOf(ModelReference);
    case "policy":
      return codecOf(pack.schemas.policy);
    case "priceList":
      return codecOf(PriceListValue);
  }
};
