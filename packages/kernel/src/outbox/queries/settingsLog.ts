/**
 * The `settingsLog` line of the question catalogue (story 62, REQ-327, INV-3, INV-24): the operator changes of the
 * settings log, through the Outbox's `settingsLog` export under the asker's own principal. A row's id is its change id.
 *
 * The rows are the export's `changes`, in the export's order (oldest first), filtered by `fromDay` and `toDay` on the
 * change's working day and by `setting` on its name. A row carries who, when and why, and the names of the people:
 * `bootstrap`'s row names the seed users, which operators read on the settings screen anyway (INV-24 holds).
 */
import { Effect } from "effect";
import type { AnswerRow, QueryLine } from "../catalogue.js";
import { Outbox } from "../Outbox.js";

export const settingsLogQuery: QueryLine<"settingsLog"> = {
  countName: "setting changes",
  rows: (planned, asker) =>
    Effect.gen(function* () {
      const outbox = yield* Outbox;
      const { filters } = planned;
      const exported = yield* outbox.export("settingsLog", asker);
      return exported.changes
        .filter(
          (change) =>
            (filters.fromDay === undefined || change.workingDay >= filters.fromDay) &&
            (filters.toDay === undefined || change.workingDay <= filters.toDay) &&
            (filters.setting === undefined || change.setting === filters.setting),
        )
        .map((change): AnswerRow => ({ _tag: "settingsLog", rowId: change.changeId, row: change }));
    }),
};
