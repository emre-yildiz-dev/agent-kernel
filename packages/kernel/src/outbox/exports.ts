/**
 * The record exports (story 22, REQ-124, REQ-136, AD-3, AD-17): one line per export, in the order of
 * `recordExportsOf`, with the roles the API's `Roles` annotation names and its builder. A line not yet built refuses as
 * `NotBuiltYet`, and the story that builds an export replaces its line. Built: `jobs` (story 22), `trace` and `energy`
 * (story 30), `cost` (story 42), `session` (story 24), `settingsLog` (story 74),
 * `financeQueue` (story 39), `updates` (story 25), `memory` (story 58), `answer` (story 69), `evals` and `drill`
 * (story 54). A builder takes the export's `params` (a job id, a range of days) when it reads one.
 */
import type { Principal } from "@kernel/domain/api/session";
import type { Role } from "@kernel/domain/vocabulary";
import type { Effect } from "effect";
import { answerExport } from "./answer.js";
import { costExport } from "./cost.js";
import { drillExport } from "./drill.js";
import { energyExport } from "./energy.js";
import { evalsExport } from "./evals.js";
import { financeQueueExport } from "./financeQueue.js";
import { jobsExport } from "./jobs.js";
import { memoryExport } from "./memory.js";
import { sessionExport } from "./session.js";
import { settingsLogExport } from "./settingsLog.js";
import { traceExport } from "./trace.js";
import { updatesExport } from "./updates.js";

/** The twelve exports, by the tag each one's Schema carries. */
export type ExportName =
  | "jobs"
  | "trace"
  | "financeQueue"
  | "energy"
  | "cost"
  | "evals"
  | "settingsLog"
  | "memory"
  | "drill"
  | "session"
  | "updates"
  | "answer";

/** One export's line: who may read it, and how it is built. */
export interface ExportEntry {
  readonly roles: ReadonlyArray<Role>;
  // biome-ignore lint/suspicious/noExplicitAny: each builder states its own value, services and errors; `Outbox.ts` names them
  readonly build: (principal: Principal, params?: unknown) => Effect.Effect<any, any, any>;
}

const built = <A, E, R>(
  roles: ReadonlyArray<Role>,
  build: (principal: Principal, params?: unknown) => Effect.Effect<A, E, R>,
) => ({ roles, build }) as const;

const everyRole: ReadonlyArray<Role> = ["employee", "finance", "operator"];

export const exportTable = {
  jobs: built(["employee", "operator"], jobsExport),
  trace: built(["operator"], traceExport),
  financeQueue: built(["finance"], financeQueueExport),
  energy: built(["operator"], energyExport),
  cost: built(["operator"], costExport),
  evals: built(["operator"], evalsExport),
  settingsLog: built(["operator"], settingsLogExport),
  memory: built(["operator", "finance"], memoryExport),
  drill: built(["operator"], drillExport),
  session: built(everyRole, sessionExport),
  updates: built(everyRole, updatesExport),
  answer: built(["employee", "operator"], answerExport),
} satisfies { readonly [N in ExportName]: ExportEntry };
