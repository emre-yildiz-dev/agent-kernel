/**
 * `settingsLog` exports for the settings screen's tests (story 62), decoded through the domain's own Schema, so a
 * fixture the server could not send fails here first. Two operators: Elif proposed a loosening change that waits;
 * Mert applied one alone; `bootstrap` wrote the first settings and the seed users.
 */
import { SettingsLogExport } from "@kernel/domain/messages/out/exports/settingsLog";
import { Schema } from "effect";

export const ANCHOR = "2026-11-26";

export const ELIF = "01890a5d-ac96-774b-bcce-b30209960001";
export const MERT = "01890a5d-ac96-774b-bcce-b30209960002";

export const BOOT_QUEUE = "01890a5d-ac96-774b-bcce-b30209962001";
export const BOOT_INTAKE = "01890a5d-ac96-774b-bcce-b30209962002";
export const BOOT_BUDGETS = "01890a5d-ac96-774b-bcce-b30209962003";
export const BOOT_USER_ONE = "01890a5d-ac96-774b-bcce-b30209962004";
export const BOOT_USER_TWO = "01890a5d-ac96-774b-bcce-b30209962005";
export const INTAKE_BY_MERT = "01890a5d-ac96-774b-bcce-b30209962006";
export const QUEUE_BY_ELIF = "01890a5d-ac96-774b-bcce-b30209962007";
export const QUEUE_BY_MERT = "01890a5d-ac96-774b-bcce-b30209962008";

const BUNDLE = "01890a5d-ac96-774b-bcce-b30209963001";
const MEMORY = "01890a5d-ac96-774b-bcce-b30209963002";
const HASH = "a3f5c0d1e2b4968877665544332211ffeeddccbbaa99887766554433221100ab";

const boot = (changeId: string, setting: string, value: unknown) => ({
  changeId,
  setting,
  value,
  who: "bootstrap",
  why: "First settings of a new database.",
  at: "2026-11-25T07:58:00.000Z",
  workingDay: 0,
  state: "applied",
});

export const intakeByMert = {
  changeId: INTAKE_BY_MERT,
  setting: "intakeThreshold",
  value: 0.85,
  who: MERT,
  why: "Receipts scored just above 0,80 fail the field check.",
  at: "2026-12-14T08:05:00.000Z",
  workingDay: 13,
  state: "applied",
  whoName: "Mert Kaya",
};

export const queueByElif = {
  changeId: QUEUE_BY_ELIF,
  setting: "queueCapacity",
  value: 60,
  who: ELIF,
  why: "Zeynep is on leave this week.",
  at: "2026-12-11T14:37:00.000Z",
  workingDay: 12,
  state: "proposed",
  whoName: "Elif Şahin",
};

/** Elif's change once Mert confirmed it: applied, with both names. */
export const queueConfirmed = {
  ...queueByElif,
  at: "2026-12-14T08:22:00.000Z",
  state: "applied",
  confirmer: MERT,
  whoName: "Elif Şahin",
  confirmerName: "Mert Kaya",
};

/**
 * Mert's own queue change: proposed after Elif's (so later in the export, which orders by proposal time) but applied
 * before Mert confirmed hers. The current value comes from the latest applied change, Elif's.
 */
export const queueByMert = {
  changeId: QUEUE_BY_MERT,
  setting: "queueCapacity",
  value: 80,
  who: MERT,
  why: "A short week.",
  at: "2026-12-12T09:00:00.000Z",
  workingDay: 12,
  state: "applied",
  whoName: "Mert Kaya",
};

const bootstrapChanges = [
  boot(BOOT_QUEUE, "queueCapacity", 90),
  boot(BOOT_INTAKE, "intakeThreshold", 0.8),
  boot(BOOT_BUDGETS, "runBudgets", { defaultMicroUsd: 50000, byIdentity: { analyst: 12000 } }),
  boot(BOOT_USER_ONE, "user", { name: "Elif Şahin", role: "operator" }),
  boot(BOOT_USER_TWO, "user", { name: "Mert Kaya", role: "operator" }),
];

const models = {
  teacher: { provider: "opencode-go", modelId: "kimi-k3.1-pro", maxOutputTokens: { value: 32768, label: "reported" } },
  scoring: { provider: "typesafe", modelId: "jev-1.14" },
  analyst: { provider: "opencode-go", modelId: "kimi-k3.1-pro", maxOutputTokens: { value: 32768, label: "reported" } },
};

/** The export with the current values, the log and one waiting change. */
export const settingsLogJson = (
  options: { readonly changes?: ReadonlyArray<unknown>; readonly queueCapacity?: number } = {},
) => ({
  _tag: "settingsLog",
  current: [
    { setting: "intakeThreshold", value: 0.85 },
    { setting: "queueCapacity", value: options.queueCapacity ?? 90 },
    { setting: "runBudgets", value: { defaultMicroUsd: 50000, byIdentity: { analyst: 12000 } } },
  ],
  changes: options.changes ?? [...bootstrapChanges, queueByElif, intakeByMert],
  bundles: [
    {
      bundleVersionId: BUNDLE,
      model: { provider: "opencode-go", modelId: "deepseek-v4.1-flash" },
      memoryVersionId: MEMORY,
      at: "2026-11-25T07:58:00.000Z",
    },
  ],
  models,
  suggestedBudgets: [
    { identity: "decider", microUsd: { value: 2350, label: "estimated" }, runs: { value: 48, label: "counted" } },
  ],
  policy: { number: { value: 2, label: "counted" }, hash: HASH },
});

/**
 * The export after Mert confirmed Elif's change, in proposal order as the server sends it: Elif's (proposed 11 Dec,
 * applied 14 Dec 08:22), Mert's queue change (12 Dec), Mert's intake change (14 Dec 08:05). The value is 60.
 */
export const confirmedJson = () =>
  settingsLogJson({ changes: [...bootstrapChanges, queueConfirmed, queueByMert, intakeByMert], queueCapacity: 60 });

/** A new database: only `bootstrap`'s changes, no suggestion and no policy version. */
export const bootstrapOnlyJson = () => {
  const { suggestedBudgets: _s, policy: _p, ...rest } = settingsLogJson({ changes: bootstrapChanges });
  return rest;
};

export const POLICY_HASH = HASH;

// Every fixture decodes as the server would send it.
const decode = Schema.decodeUnknownSync(Schema.toCodecJson(SettingsLogExport));
decode(settingsLogJson());
decode(confirmedJson());
decode(bootstrapOnlyJson());
