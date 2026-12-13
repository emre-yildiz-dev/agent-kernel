/**
 * The `jobs` line of the question catalogue (story 68, REQ-306, INV-3, INV-24): the asker's jobs, through the Outbox's
 * `jobs` export under the asker's own principal, so an employee reads only their own jobs and the query cannot name a
 * submitter. A row's id is its job id.
 *
 * The export's rows carry no kind, level or bundle version. For those filters the line reads the events of the jobs
 * the scoped export returned, and no other: the kind is the first kind a `KindDerived` names; the level is the one of
 * the run that issued the decision (a passed-up job is decided at the teacher level with no second `LevelChosen`), as
 * the jobs projection takes it, else the first `LevelChosen` that is not a shadow; the bundle version comes from that
 * `LevelChosen`. A job without one does not match its filter.
 */
import type { KindDerived, LevelChosen } from "@kernel/domain/events/walk";
import type { Level } from "@kernel/domain/vocabulary";
import { Effect } from "effect";
import type { StoredEvent } from "../../record/projection.js";
import { Record } from "../../record/Record.js";
import type { AnswerRow, PlannedOf, QueryLine } from "../catalogue.js";
import { Outbox } from "../Outbox.js";

type Filters = PlannedOf<"jobs">["filters"];

/** Whether a job's events match the kind, level and bundle filters. */
const matchesEvents = (stored: ReadonlyArray<StoredEvent>, filters: Filters): boolean => {
  const kind = stored
    .map((s) => s.event)
    .find((event): event is KindDerived => event._tag === "KindDerived" && event.kind !== undefined)?.kind;
  const chosen = stored
    .map((s) => s.event)
    .find((event): event is LevelChosen => event._tag === "LevelChosen" && !event.shadow);
  const decidedBy = stored
    .map((s) => s.event as { readonly _tag: string; readonly by?: { readonly _tag: string; readonly level?: Level } })
    .find((event) => event._tag === "DecisionIssued" && event.by?._tag === "Run")?.by?.level;
  const level = decidedBy ?? chosen?.level;
  return (
    (filters.kind === undefined || kind === filters.kind) &&
    (filters.level === undefined || level === filters.level) &&
    (filters.bundleVersionId === undefined || chosen?.bundleVersionId === filters.bundleVersionId)
  );
};

export const jobsQuery: QueryLine<"jobs"> = {
  countName: "jobs",
  rows: (planned, asker) =>
    Effect.gen(function* () {
      const outbox = yield* Outbox;
      const record = yield* Record;
      const { filters } = planned;
      const exported = yield* outbox.export("jobs", asker);
      const byRow = exported.rows.filter(
        (row) =>
          (filters.jobId === undefined || row.jobId === filters.jobId) &&
          (filters.fromDay === undefined || row.workingDay >= filters.fromDay) &&
          (filters.toDay === undefined || row.workingDay <= filters.toDay),
      );
      const needsEvents =
        filters.kind !== undefined || filters.level !== undefined || filters.bundleVersionId !== undefined;
      const kept = needsEvents
        ? yield* Effect.filter(byRow, (row) =>
            Effect.map(record.eventsOfJob(row.jobId), (stored) => matchesEvents(stored, filters)),
          )
        : byRow;
      return kept.map((row): AnswerRow => ({ _tag: "jobs", rowId: row.jobId, row }));
    }),
};
