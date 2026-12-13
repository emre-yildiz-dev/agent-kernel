/**
 * The `memory` line of the question catalogue (story 61, REQ-327, REQ-363, INV-3, INV-24): the precedents live in the
 * newest memory version, through the Outbox's `memory` export under the asker's own principal. A row's id is its
 * precedent id.
 *
 * The line reads the export's `precedents` and nothing else of it: a merged entry is not a precedent row, and an
 * original a merge retired is in no row, so no answer and no interpreting input ever holds one. The export is read
 * without params, so it never carries a run's handed input. The `kind` filter keeps the precedents of one kind.
 */
import { Effect } from "effect";
import type { AnswerRow, QueryLine } from "../catalogue.js";
import { Outbox } from "../Outbox.js";

export const memoryQuery: QueryLine<"memory"> = {
  countName: "precedents",
  rows: (planned, asker) =>
    Effect.gen(function* () {
      const outbox = yield* Outbox;
      const { kind } = planned.filters;
      const exported = yield* outbox.export("memory", asker);
      return exported.precedents
        .filter((row) => kind === undefined || row.kind === kind)
        .map((row): AnswerRow => ({ _tag: "memory", rowId: row.precedentId, row }));
    }),
};
