/**
 * The `energy` line of the question catalogue (story 44, REQ-327, REQ-309, AD-21 rules 3 and 8, INV-3, INV-24): energy
 * per decision, through the Outbox's `energy` export under the asker's own principal (an operator; the export refuses
 * every other role). A row's id is `day/kind/level/purpose`, with `-` for an absent kind or level: the export emits one
 * row per such key.
 *
 * - The planned `fromDay` and `toDay` are the export's own params: the export defaults `toDay` to the last recorded
 *   working day and `fromDay` to `toDay`. A param the plan does not name is left out, never sent as `undefined`.
 * - The rows are the export's `perDecision` rows only, whose purpose is live, shadow or replay. A question's own cost
 *   (`perQuestion`, purpose `question`) is never a row, so the analyst never reads its own metering (REQ-309).
 * - Kind, level and purpose filter the rows; a row without a kind or a level does not match that filter.
 * - A Sum of `microUsd` adds each row's `energy` with its label, the price lists it names (`energy.priceListVersionId`
 *   and `priceListVersionIds`) and its basis (story 101, REQ-595).
 */
import { Effect } from "effect";
import type { AnswerRow, PlannedOf, QueryLine } from "../catalogue.js";
import type { SumPart } from "../figures.js";
import { Outbox, type RecordExport } from "../Outbox.js";

type EnergyRow = Extract<RecordExport, { readonly _tag: "energy" }>["perDecision"][number];
type Filters = PlannedOf<"energy">["filters"];

/** The row's id: its working day, kind, level and purpose. */
export const energyRowId = (row: EnergyRow): string =>
  `${row.workingDay}/${row.kind ?? "-"}/${row.level ?? "-"}/${row.purpose}`;

const matches = (row: EnergyRow, filters: Filters): boolean =>
  (filters.kind === undefined || row.kind === filters.kind) &&
  (filters.level === undefined || row.level === filters.level) &&
  (filters.purpose === undefined || row.purpose === filters.purpose);

export const energyQuery: QueryLine<"energy"> = {
  countName: "energy rows",
  rows: (planned, asker) =>
    Effect.gen(function* () {
      const outbox = yield* Outbox;
      const { filters } = planned;
      const params = {
        ...(filters.fromDay === undefined ? {} : { fromDay: filters.fromDay }),
        ...(filters.toDay === undefined ? {} : { toDay: filters.toDay }),
      };
      const exported = yield* outbox.export("energy", asker, params);
      return exported.perDecision
        .filter((row) => matches(row, filters))
        .map((row): AnswerRow => ({ _tag: "energy", rowId: energyRowId(row), row }));
    }),
  sumParts: (_field, rows) =>
    rows.flatMap((answerRow): ReadonlyArray<SumPart> => {
      if (answerRow._tag !== "energy") return [];
      const { energy, priceListVersionIds } = answerRow.row;
      return [
        {
          value: energy.microUsd,
          label: energy.label,
          priceListVersionIds: [energy.priceListVersionId, ...(priceListVersionIds ?? [])],
          ...(energy.basis === undefined ? {} : { basis: energy.basis }),
        },
      ];
    }),
};
