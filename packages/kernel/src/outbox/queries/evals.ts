/**
 * The `evals` line of the question catalogue (story 55, REQ-327, INV-3, INV-24, INV-27): the evals export's rows,
 * through the Outbox's `evals` export under the asker's own principal. A row's id is `<bundleVersionId>:<kind>`: the
 * export has one row per bundle version and kind.
 *
 * The planned filters `kind` and `bundleVersionId` are the export's own params, so the export narrows its rows itself.
 * Each row is handed on as the export built it: its upper bound is the export's, never computed again (INV-27).
 */
import { Effect } from "effect";
import type { AnswerRow, QueryLine } from "../catalogue.js";
import { Outbox } from "../Outbox.js";

export const evalsQuery: QueryLine<"evals"> = {
  countName: "evals rows",
  rows: (planned, asker) =>
    Effect.gen(function* () {
      const outbox = yield* Outbox;
      const exported = yield* outbox.export("evals", asker, planned.filters);
      return exported.rows.map(
        (row): AnswerRow => ({ _tag: "evals", rowId: `${row.bundleVersionId}:${row.kind}`, row }),
      );
    }),
};
