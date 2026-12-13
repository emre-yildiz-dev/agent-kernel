/**
 * The question catalogue (story 68, REQ-304, REQ-305, REQ-306, REQ-307, REQ-308, REQ-358, AD-21 rules 2, 3, 8 and 10):
 * the closed list of exports a question may read, one line per export, each in its own file under `queries/`. A later
 * screen story adds one `queries/<export>.ts` and one line here (REQ-327).
 *
 * - `catalogueOf(role)`: the exports a role may plan a query on. Finance has none (AD-16, AD-21 rule 1), whatever a
 *   line's export roles say. For employee and operator it is the lines whose export the role may read through the API
 *   (`exportTable`), so a role never plans what it may not read (REQ-358).
 * - `runQuery(planned, asker)`: refuses a planned `NoQuery` (story 69, REQ-548: the planner found no catalogue query
 *   that fits) as `QuestionNoQueryFits`, and a query outside the asker's catalogue as `QuestionOutsideCatalogue`,
 *   both before it fetches anything. A planned kind filter that names a kind no job in the record holds is refused as
 *   `QuestionPlanningFailed`, also before anything is fetched (story 69 fix, architecture 1.6.39, AD-21 rule 3), for
 *   every export with a kind filter: a made-up kind is a refused question, never a count of zero. A kind the policy
 *   names but no job holds yet is refused too (the safe side). Otherwise the line fetches through `Outbox.export` under the asker's own principal
 *   (INV-3, INV-24): the scope comes from the principal, never from the query. The figures are computed over every
 *   matching row, then the newest `min(planned rowCap, questionRowCap)` rows are kept in their export order. No model
 *   is called and nothing is written.
 *
 * AD-21 rule 8, INV-24: no line reads a question's own metering, and metering lines are operator-only. The `energy`
 * line (story 44) reads the export's `perDecision` rows only, whose purpose is live, shadow or replay, never
 * `question`; the `cost` line (story 45) reads the cost export, which leaves out purpose `question`.
 *
 * @module
 */

import { Db } from "@kernel/db/Db";
import { jobs } from "@kernel/db/schema/projection";
import type { RoleRefused } from "@kernel/domain/api/errors";
import type { Principal } from "@kernel/domain/api/session";
import {
  type NotBuiltYet,
  QuestionNoQueryFits,
  QuestionOutsideCatalogue,
  QuestionPlanningFailed,
} from "@kernel/domain/errors";
import type { AnswerFigure, answerRowOf } from "@kernel/domain/messages/out/exports/answer";
import type { DomainPack } from "@kernel/domain/pack";
import type { ExportName, PlannedQuery } from "@kernel/domain/query";
import type { Role } from "@kernel/domain/vocabulary";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { RecordUnavailable } from "../record/errors.js";
import type { Record } from "../record/Record.js";
import { Settings } from "../settings/Settings.js";
import type { NotVisible, NotYetIssued } from "./errors.js";
import { exportTable } from "./exports.js";
import { countFigure, type SumPart, sumFigure } from "./figures.js";
import type { Outbox } from "./Outbox.js";
import { costQuery } from "./queries/cost.js";
import { drillQuery } from "./queries/drill.js";
import { energyQuery } from "./queries/energy.js";
import { evalsQuery } from "./queries/evals.js";
import { jobsQuery } from "./queries/jobs.js";
import { memoryQuery } from "./queries/memory.js";
import { settingsLogQuery } from "./queries/settingsLog.js";
import { traceQuery } from "./queries/trace.js";

/** One row of an answer: the export it came from, its id (a job id, an event id) and the export's row. */
export type AnswerRow = ReturnType<typeof answerRowOf<DomainPack>>["Type"];

/** The planned query of one export. */
export type PlannedOf<N extends ExportName> = Extract<PlannedQuery, { readonly _tag: N }>;

/** One catalogue line: how a planned query on its export is fetched and filtered, and what its count is called. */
export interface QueryLine<N extends ExportName> {
  /** The name of the count figure. */
  readonly countName: string;
  /**
   * Every row of the export that the asker's principal may read and that matches the planned filters, in the
   * export's order (oldest first). Fetched through `Outbox.export` under `asker` only.
   */
  rows(
    planned: PlannedOf<N>,
    asker: Principal,
  ): Effect.Effect<
    ReadonlyArray<AnswerRow>,
    RoleRefused | NotBuiltYet | NotVisible | NotYetIssued | RecordUnavailable,
    Outbox | Record
  >;
  /**
   * The labelled parts a Sum of `field` adds, for an export whose planned query allows a Sum. A money part also names
   * its price lists and its basis (story 101), so the Sum figure names them.
   */
  readonly sumParts?: (field: string, rows: ReadonlyArray<AnswerRow>) => ReadonlyArray<SumPart>;
}

/** A catalogue: at most one line per export. */
export type QuestionLines = { readonly [N in ExportName]?: QueryLine<N> };

/** The question catalogue: one line per export (REQ-304). No line reads a question's own metering (AD-21 rule 8). */
export const questionCatalogue: QuestionLines = {
  jobs: jobsQuery,
  trace: traceQuery,
  evals: evalsQuery,
  cost: costQuery,
  energy: energyQuery,
  settingsLog: settingsLogQuery,
  memory: memoryQuery,
  drill: drillQuery,
};

/**
 * The exports `role` may plan a query on, in the catalogue's order: none for finance; otherwise the lines whose
 * export the role may read through the API.
 */
export const catalogueOf = (role: Role, lines: QuestionLines = questionCatalogue): ReadonlyArray<ExportName> => {
  if (role === "finance") return [];
  return (Object.keys(lines) as Array<ExportName>).filter(
    (name) => lines[name] !== undefined && exportTable[name].roles.includes(role),
  );
};

/** What `runQuery` answers: the query, the kept rows and the kernel's figures. */
export interface QueryResult {
  readonly query: PlannedQuery;
  readonly rows: ReadonlyArray<AnswerRow>;
  readonly figures: ReadonlyArray<AnswerFigure>;
}

/**
 * Runs a planned query for `asker`. THE one place where a planned `NoQuery` becomes the answer: refused as
 * `QuestionNoQueryFits`, with nothing fetched. Refused `QuestionOutsideCatalogue`, with nothing fetched, when the
 * export is not in the asker's catalogue. The Outbox's `RoleRefused`, `NotBuiltYet` and `NotYetIssued` are refusals
 * too (they cannot occur for a catalogue line, but the path stays closed); a `NotVisible` is zero rows;
 * `RecordUnavailable` passes through.
 */
/** The kind a planned query filters on, if its export has a kind filter and the query sets it. */
export const plannedKindOf = (planned: PlannedQuery): string | undefined => {
  const filters = (planned as { readonly filters?: { readonly kind?: unknown } }).filters;
  return typeof filters?.kind === "string" ? filters.kind : undefined;
};

/** Whether some job in the record holds `kind` (the `jobs` projection, rebuilt from the record). */
const kindHeld = (kind: string) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const rows = yield* db.select({ kind: jobs.kind }).from(jobs).where(eq(jobs.kind, kind)).limit(1);
    return rows.length > 0;
  }).pipe(Effect.mapError(() => new RecordUnavailable()));

export const runQuery = Effect.fnUntraced(function* (
  planned: PlannedQuery,
  asker: Principal,
): Effect.fn.Return<
  QueryResult,
  QuestionNoQueryFits | QuestionOutsideCatalogue | QuestionPlanningFailed | RecordUnavailable,
  Outbox | Record | Settings | Db
> {
  if (planned._tag === "NoQuery") return yield* new QuestionNoQueryFits();
  if (!catalogueOf(asker.role).includes(planned._tag)) return yield* new QuestionOutsideCatalogue();
  // A kind no job holds is the planner's guess, never a filter that matches nothing (story 69 fix, AD-21 rule 3).
  const kind = plannedKindOf(planned);
  if (kind !== undefined && !(yield* kindHeld(kind))) return yield* new QuestionPlanningFailed();
  // A documented narrowing: the line of `planned._tag` takes the planned query of that tag.
  const line = questionCatalogue[planned._tag] as QueryLine<ExportName> | undefined;
  if (line === undefined) return yield* new QuestionOutsideCatalogue();
  const aggregate = planned.aggregate;
  // A Sum the line cannot add is refused before anything is fetched.
  if (aggregate?._tag === "Sum" && line.sumParts === undefined) return yield* new QuestionOutsideCatalogue();

  const matching = yield* line.rows(planned as PlannedOf<ExportName>, asker).pipe(
    Effect.catchTags({
      NotVisible: () => Effect.succeed([] as ReadonlyArray<AnswerRow>),
      RoleRefused: () => Effect.fail(new QuestionOutsideCatalogue()),
      NotBuiltYet: () => Effect.fail(new QuestionOutsideCatalogue()),
      // The answer export's own refusal (story 69): never raised by a catalogue line's export.
      NotYetIssued: () => Effect.fail(new QuestionOutsideCatalogue()),
    }),
  );

  let figures: ReadonlyArray<AnswerFigure> = [];
  if (aggregate?._tag === "Count") figures = [countFigure(line.countName, matching.length)];
  else if (aggregate?._tag === "Sum" && line.sumParts !== undefined) {
    figures = [sumFigure(aggregate.field, line.sumParts(aggregate.field, matching))];
  }

  const settings = yield* Settings;
  const { questionRowCap } = yield* settings.values;
  const cap = Math.min(planned.rowCap, questionRowCap);
  return { query: planned, rows: matching.slice(Math.max(0, matching.length - cap)), figures };
});
