/**
 * The settings screen's words and its form's rules (story 62, REQ-252, INV-20, INV-21): a setting's name in words, a
 * value as people read it, the list of settings the form may propose, the draft and what is missing from it, and the
 * sentence for each refusal.
 *
 * Nothing here computes a figure (INV-20): a number is written with grouped digits or a decimal comma, a structured
 * value as compact JSON. The value the form sends is `JSON.parse` of what was typed, as typed.
 */
import { Schema } from "effect";
import { failureCopy } from "../../api/failure.js";
import { groupDigits } from "../../ui/labelledNumber.js";
import type { Action, Refusal } from "./commands.js";
import type { SettingsLogExport } from "./queries.js";

// SETTING NAMES IN WORDS

/** A known setting's name in words. A name not listed is shown as sent. */
const settingWords: Readonly<Record<string, string>> = {
  intakeThreshold: "Intake passes at",
  burnIn: "Burn-in decay",
  queueCapacity: "Queue capacity",
  kindsBeingEarned: "Kinds being earned",
  mixedInPercent: "Mixed-in receipts, percent",
  goldenSet: "Golden set",
  earnedKindsCap: "Cap on earned kinds",
  precedentCapacity: "Precedent capacity",
  rollingWindowDays: "Rolling window of the judged pool, working days",
  runBudgets: "Run budgets, µUSD",
  callTimeouts: "Call timeouts, milliseconds",
  transientRetries: "Retries of a transient provider error",
  watchdogMinutes: "Watchdog, minutes",
  dailyCapMicroUsd: "Daily spend cap, µUSD",
  imageMaxBytes: "Largest receipt image, bytes",
  imageEstimateTokens: "Tokens estimated for an image",
  questionRowCap: "Rows a query returns at most",
  questionsPerDay: "Questions a person may ask a day",
  teacherModel: "Teacher's model reference",
  scoringModel: "Scoring model's reference",
  analystModel: "Analyst's model reference",
  mode: "Database mode",
  anchorDate: "Date of working day 1",
  bundle: "Student version",
  user: "Seed user",
  priceList: "Price list",
  policy: "Policy",
};

export const settingLabel = (setting: string): string => settingWords[setting] ?? setting;

/** The model-reference settings, which the export types in `models`: always in the form's list. */
export const modelSettings = ["teacherModel", "scoringModel", "analystModel"] as const;
export type ModelSetting = (typeof modelSettings)[number];

const modelKey: { readonly [S in ModelSetting]: keyof SettingsLogExport["models"] } = {
  teacherModel: "teacher",
  scoringModel: "scoring",
  analystModel: "analyst",
};

/**
 * The settings the form may propose: every current setting as sent, then the three model references. Nothing that
 * publishes a bundle, promotes a version or writes a rule: `policy`, `mode`, `anchorDate`, `workingDay`, `bundle`,
 * `user` and `priceList` are never listed, even if an export were to send one.
 */
export const forbiddenSettings: ReadonlyArray<string> = [
  "policy",
  "mode",
  "anchorDate",
  "workingDay",
  "bundle",
  "user",
  "priceList",
];

export const proposableSettings = (exported: SettingsLogExport): ReadonlyArray<string> =>
  [...exported.current.map((current) => current.setting), ...modelSettings].filter(
    (setting, at, all) => !forbiddenSettings.includes(setting) && all.indexOf(setting) === at,
  );

/** A setting's current value as the export sends it: a model reference as its provider and model id only. */
export const currentValueOf = (exported: SettingsLogExport, setting: string): Schema.Json | undefined => {
  if ((modelSettings as ReadonlyArray<string>).includes(setting)) {
    const model = exported.models[modelKey[setting as ModelSetting]];
    return { provider: model.provider, modelId: model.modelId };
  }
  return exported.current.find((current) => current.setting === setting)?.value;
};

// VALUES IN WORDS

/** A decimal with a comma, digits as sent: `0.85` is `0,85`. */
const decimalWords = (value: number): string => {
  const sign = value < 0 ? "-" : "";
  const [whole = "0", fraction] = String(Math.abs(value)).split(".");
  const grouped = /^\d+$/.test(whole) && Number.isSafeInteger(Number(whole)) ? groupDigits(Number(whole)) : whole;
  return fraction === undefined ? `${sign}${grouped}` : `${sign}${grouped},${fraction}`;
};

/** How a value is drawn: a number or a word as text, a structured value as compact JSON in `code`. */
export type ValueView = Readonly<{ text: string; code: boolean }>;

export const valueView = (value: Schema.Json | undefined): ValueView => {
  if (value === undefined) return { text: "not in the settings export", code: false };
  if (typeof value === "number") {
    // Exponent notation (very large or small numbers) is left as JavaScript writes it.
    return { text: /e/i.test(String(value)) ? String(value) : decimalWords(value), code: false };
  }
  if (typeof value === "string") return { text: value, code: false };
  return { text: JSON.stringify(value), code: true };
};

/** A value in one line of words, for a chip or a hint. */
export const valueText = (value: Schema.Json | undefined): string => valueView(value).text;

// THE DRAFT

export const Draft = Schema.Struct({ setting: Schema.String, value: Schema.String, why: Schema.String });
export type Draft = typeof Draft.Type;

/** The form's fields, in the order it shows them. */
export const FieldName = Schema.Literals(["setting", "value", "why"]);
export type FieldName = typeof FieldName.Type;

export const missingWords: { readonly [F in FieldName]: string } = {
  setting: "Choose a setting.",
  value: 'Write the new value as JSON, such as 60, 0.85, "text" or {"key": 1}.',
  why: "Write why. It is recorded as written.",
};

/** The value typed, parsed as JSON; `undefined` when it is not JSON. */
export const parsedValue = (text: string): { readonly value: Schema.Json } | undefined => {
  if (text.trim() === "") return undefined;
  try {
    return { value: JSON.parse(text) as Schema.Json };
  } catch {
    return undefined;
  }
};

/** Every field that keeps the draft from being sent, in the form's order. A why of spaces only is missing. */
export const missingOf = (draft: Draft): ReadonlyArray<FieldName> => [
  ...(draft.setting === "" ? (["setting"] as const) : []),
  ...(parsedValue(draft.value) === undefined ? (["value"] as const) : []),
  ...(draft.why.trim() === "" ? (["why"] as const) : []),
];

/** The draft for `setting`: its current value as JSON in the value field, the why kept. */
export const draftFor = (exported: SettingsLogExport, setting: string, why: string): Draft => {
  const current = currentValueOf(exported, setting);
  return { setting, value: current === undefined ? "" : JSON.stringify(current), why };
};

// REFUSALS IN WORDS

const notDone = (action: Action) => (action === "propose" ? "Not proposed." : "Not confirmed.");

/** The sentence a refusal shows on the composer's or the dialog's first line. */
export const refusalWords = (action: Action, refusal: Refusal): string => {
  const head = notDone(action);
  switch (refusal._tag) {
    case "UnknownSetting":
      return `${head} The kernel has no setting of this name.`;
    case "ValueRefused":
      return `${head} The setting does not take this value. Write it in the form of its current value.`;
    case "SettingIsFixed":
      return `${head} This setting is fixed for the database's life.`;
    case "ModeMismatch":
      return `${head} The change does not fit this database's mode.`;
    case "ChangeAlreadyApplied":
      return `${head} The change is already applied.`;
    case "ChangeNotFound":
      return `${head} No change has this id.`;
    case "ConfirmerIsProposer":
      return `${head} The proposer of a change cannot confirm it.`;
    case "Refused":
      return `${head} The kernel refused the message.`;
    case "NotSent":
      return `${head} ${failureCopy(refusal.failure)}`;
  }
};
