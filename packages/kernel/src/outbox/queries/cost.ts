/**
 * The `cost` line of the question catalogue (story 45, REQ-327, REQ-309, INV-3, INV-9, INV-24, AD-21 rule 8): the
 * rows of the Outbox's `cost` export, under the asker's own principal. Only an operator reads that export, so only an
 * operator's catalogue holds this line (`catalogueOf`).
 *
 * - The range goes to the export as its params (`fromDay`, `toDay`), only the sides the planned query names.
 * - Identity, provider, level and purpose filter the export's rows. A row without a level (the scoring model's) does
 *   not match a level filter.
 * - A row's id is its key, joined with `|`: identity, provider, model id, level, purpose, price-list version; an
 *   absent part is empty.
 * - `sumParts`: a Sum of `microUsd` adds each row's `cost`, of `inputTokens` or `outputTokens` each row's token count,
 *   each with its own label. A row without the number gives no part, so an absent number never counts as 0 (INV-9).
 *   A `cost` part also names its price list and its basis (story 101, REQ-595); a token part names neither.
 *
 * No question's cost is a row: the cost export leaves out purpose `question` (AD-21 rule 8), and the planned query's
 * purpose filter cannot name it (`MeteredPurpose`).
 */
import type { CostRow } from "@kernel/domain/messages/out/exports/cost";
import { Effect } from "effect";
import type { AnswerRow, QueryLine } from "../catalogue.js";
import type { SumPart } from "../figures.js";
import { Outbox } from "../Outbox.js";

type CostAnswerRow = Extract<AnswerRow, { readonly _tag: "cost" }>;

/** The row's key, joined with `|`. */
export const costRowId = (row: CostRow): string =>
  [
    row.identity,
    row.model.provider,
    row.model.modelId,
    row.level ?? "",
    row.purpose,
    row.cost?.priceListVersionId ?? "",
  ].join("|");

const rowOf = (row: CostRow): AnswerRow => ({ _tag: "cost", rowId: costRowId(row), row });

/** The labelled number a Sum of `field` adds for one row, if the row carries it. */
const partOf = (field: string, row: CostRow): SumPart | undefined => {
  switch (field) {
    case "microUsd":
      return row.cost === undefined
        ? undefined
        : {
            value: row.cost.microUsd,
            label: row.cost.label,
            priceListVersionIds: [row.cost.priceListVersionId],
            ...(row.cost.basis === undefined ? {} : { basis: row.cost.basis }),
          };
    case "inputTokens":
      return row.inputTokens === undefined ? undefined : { value: row.inputTokens.value, label: row.inputTokens.label };
    case "outputTokens":
      return row.outputTokens === undefined
        ? undefined
        : { value: row.outputTokens.value, label: row.outputTokens.label };
    default:
      return undefined;
  }
};

export const costQuery: QueryLine<"cost"> = {
  countName: "cost rows",
  rows: (planned, asker) =>
    Effect.gen(function* () {
      const outbox = yield* Outbox;
      const { filters } = planned;
      const exported = yield* outbox.export("cost", asker, {
        ...(filters.fromDay === undefined ? {} : { fromDay: filters.fromDay }),
        ...(filters.toDay === undefined ? {} : { toDay: filters.toDay }),
      });
      return exported.rows
        .filter(
          (row) =>
            (filters.identity === undefined || row.identity === filters.identity) &&
            (filters.provider === undefined || row.model.provider === filters.provider) &&
            (filters.level === undefined || row.level === filters.level) &&
            (filters.purpose === undefined || row.purpose === filters.purpose),
        )
        .map(rowOf);
    }),
  sumParts: (field, rows) =>
    rows.flatMap((answerRow) => {
      if (answerRow._tag !== "cost") return [];
      const part = partOf(field, (answerRow as CostAnswerRow).row);
      return part === undefined ? [] : [part];
    }),
};
