/**
 * Real export shapes for the web tests, decoded through the domain's own Schemas, so a fixture the server could not
 * send fails here first.
 */
import { CostExport } from "@kernel/domain/messages/out/exports/cost";
import { EnergyExport } from "@kernel/domain/messages/out/exports/energy";
import { SessionExport } from "@kernel/domain/messages/out/exports/session";
import { UpdateNotice } from "@kernel/domain/messages/out/exports/updates";
import { Schema } from "effect";

export const UUID7 = "01890a5d-ac96-774b-bcce-b302099a8057";
export const UUID7_B = "01890a5d-ac96-774b-bcce-b302099a8058";
export const PRICE_LIST = "01890a5d-ac96-774b-bcce-b302099a8059";

const money = (microUsd: number, label = "converted") => ({ microUsd, label, priceListVersionId: PRICE_LIST });

export const energyJson = {
  _tag: "energy",
  perDecision: [
    {
      workingDay: 2,
      kind: "taxi",
      level: "student",
      purpose: "live",
      decisions: { value: 271, label: "counted" },
      energy: money(9152),
    },
    {
      workingDay: 1,
      kind: "meal",
      level: "teacher",
      purpose: "shadow",
      decisions: { value: 7290, label: "counted" },
      energy: money(11057, "estimated"),
    },
  ],
  humanMinutes: [{ workingDay: 1, minutes: { value: 42, label: "reported" } }],
  perQuestion: [],
  distillation: [],
};

export const energyExport = Schema.decodeUnknownSync(EnergyExport)(energyJson);

export const costJson = {
  _tag: "cost",
  rows: [
    {
      identity: "extractor",
      model: { provider: "scripted", modelId: "weak-student" },
      level: "student",
      purpose: "live",
      calls: { value: 12, label: "counted" },
      runs: { value: 6, label: "counted" },
      budgetStops: { value: 0, label: "counted" },
      unreported: { value: 1, label: "counted" },
      inputTokens: { value: 120000, label: "estimated", source: "scripted" },
      outputTokens: { value: 3400, label: "estimated", source: "scripted" },
      cost: money(1250000),
    },
  ],
};

export const costExport = Schema.decodeUnknownSync(CostExport)(costJson);

export const sessionJson = {
  _tag: "session",
  userId: UUID7,
  name: "ayse",
  role: "employee",
  mode: "simulation",
  anchorDate: "2026-12-01",
  workingDay: 3,
  questionsPerDay: 30,
};

export const sessionExport = Schema.decodeUnknownSync(SessionExport)(sessionJson);

export const notice = Schema.decodeUnknownSync(UpdateNotice)({
  _tag: "updates",
  eventId: UUID7_B,
  subject: { _tag: "Job", jobId: UUID7 },
});
