/**
 * The `trace` line of the question catalogue (story 68, REQ-306, REQ-309, INV-3, INV-24): run trace entries, through
 * the Outbox's `trace` export under the asker's own principal. A row's id is its event id.
 *
 * - With a `jobId`: that job's trace. A job the asker cannot see, or that does not exist, is zero rows.
 * - Without one: the trace of every job in the asker's `jobs` export, concatenated in that export's order (oldest job
 *   first, each job's entries in append order), so the newest jobs' entries come last.
 *
 * A question's runs and calls carry `Subject.Question`: they belong to no job, so no trace entry is one of them.
 */
import { Effect } from "effect";
import type { AnswerRow, QueryLine } from "../catalogue.js";
import { Outbox, type RecordExport } from "../Outbox.js";

type TraceEntry = Extract<RecordExport, { readonly _tag: "trace" }>["entries"][number];

const rowOf = (entry: TraceEntry): AnswerRow => ({ _tag: "trace", rowId: entry.eventId, row: entry });

export const traceQuery: QueryLine<"trace"> = {
  countName: "trace entries",
  rows: (planned, asker) =>
    Effect.gen(function* () {
      const outbox = yield* Outbox;
      const { jobId } = planned.filters;
      if (jobId !== undefined) {
        const trace = yield* outbox.export("trace", asker, { jobId });
        return trace.entries.map(rowOf);
      }
      const jobs = yield* outbox.export("jobs", asker);
      const traces = yield* Effect.forEach(jobs.rows, (row) =>
        outbox.export("trace", asker, { jobId: row.jobId }).pipe(
          Effect.map((trace) => trace.entries),
          Effect.catchTag("NotVisible", () => Effect.succeed([] as ReadonlyArray<TraceEntry>)),
        ),
      );
      return traces.flat().map(rowOf);
    }),
};
