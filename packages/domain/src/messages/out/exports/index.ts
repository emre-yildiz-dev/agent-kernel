/**
 * The `RecordExport` out message (story 18, AD-3): a read-only cut of the record for one purpose. Twelve exports, each
 * tagged with its name; the nine queryable ones share their names with `ExportName`.
 */
import { Schema } from "effect";
import type { DomainPack } from "../../../pack.js";
import { answerExportOf } from "./answer.js";
import { CostExport } from "./cost.js";
import { DrillExport } from "./drill.js";
import { EnergyExport } from "./energy.js";
import { EvalsExport } from "./evals.js";
import { financeQueueExportOf } from "./financeQueue.js";
import { jobsExportOf } from "./jobs.js";
import { memoryExportOf } from "./memory.js";
import { SessionExport } from "./session.js";
import { SettingsLogExport } from "./settingsLog.js";
import { traceExportOf } from "./trace.js";
import { UpdateNotice } from "./updates.js";

export * from "./answer.js";
export * from "./cost.js";
export * from "./drill.js";
export * from "./energy.js";
export * from "./evals.js";
export * from "./financeQueue.js";
export * from "./jobs.js";
export * from "./memory.js";
export * from "./session.js";
export * from "./settingsLog.js";
export * from "./trace.js";
export * from "./updates.js";

/** Every export Schema of a pack, as a tuple, in the capability map's order. */
export const recordExportsOf = <P extends DomainPack>(pack: P) =>
  [
    jobsExportOf(pack),
    traceExportOf(pack),
    financeQueueExportOf(pack),
    EnergyExport,
    CostExport,
    EvalsExport,
    SettingsLogExport,
    memoryExportOf(pack),
    DrillExport,
    SessionExport,
    UpdateNotice,
    answerExportOf(pack),
  ] as const;

export const recordExportOf = <P extends DomainPack>(pack: P) => Schema.Union(recordExportsOf(pack));
