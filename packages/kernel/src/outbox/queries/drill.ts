/**
 * The `drill` line of the question catalogue (story 56, REQ-327, AD-21, INV-3, INV-24): the drill's rows by working day,
 * through the Outbox's `drill` export under the asker's own principal (an operator; the export refuses every other
 * role). A row's id is its working day: the export sends one row per working day.
 *
 * The planned `fromDay`, `toDay` and `kind` are the export's own params, passed straight through: the export defaults
 * `fromDay` to 0 and `toDay` to the last recorded working day, and `kind` narrows the judged sample, its errors and the
 * demotions. A param the plan does not name is left out, never sent as `undefined`. The rows are the export's, in its
 * order (oldest first); nothing is filtered here.
 */
import { Effect } from "effect";
import type { AnswerRow, QueryLine } from "../catalogue.js";
import { Outbox } from "../Outbox.js";

export const drillQuery: QueryLine<"drill"> = {
  countName: "drill days",
  rows: (planned, asker) =>
    Effect.gen(function* () {
      const outbox = yield* Outbox;
      const { filters } = planned;
      const params = {
        ...(filters.fromDay === undefined ? {} : { fromDay: filters.fromDay }),
        ...(filters.toDay === undefined ? {} : { toDay: filters.toDay }),
        ...(filters.kind === undefined ? {} : { kind: filters.kind }),
      };
      const exported = yield* outbox.export("drill", asker, params);
      return exported.rows.map((row): AnswerRow => ({ _tag: "drill", rowId: String(row.workingDay), row }));
    }),
};
