/**
 * The Cost screen's reads (story 45, REQ-250, AD-20, INV-20), each for one working day, through the typed client:
 *
 * - `CostQuery`: the `cost` export with `fromDay` and `toDay` both the chosen day.
 * - `QuestionCostQuery`: the `energy` export for the same day, of which the screen reads `perQuestion` only, for the
 *   analyst-questions card. Energy itself is the Energy screen's.
 *
 * Both carry `RecordExports`, so the root's update stream refetches them; the screen opens no stream of its own. A
 * failure ends as a field-free `Failure`, never a client error.
 */
import { CostExport } from "@kernel/domain/messages/out/exports/cost";
import { QuestionCost } from "@kernel/domain/messages/out/exports/energy";
import { WorkingDay } from "@kernel/domain/vocabulary";
import { Effect, Schema } from "effect";
import { Query } from "effect/ui";
import { ApiClient } from "../../api/client.js";
import { Failure, projectFailure } from "../../api/failure.js";
import { RecordExports } from "../../refresh.js";
import { settleRead } from "../trace/queries.js";

export type CostValue = typeof CostExport.Type;
export type CostRow = CostValue["rows"][number];
export type BudgetStopRow = NonNullable<CostValue["budgetStops"]>[number];
export type UnreportedRow = NonNullable<CostValue["unreportedCalls"]>[number];
export type QuestionCostRow = typeof QuestionCost.Type;

/** The range of one working day, as the export's params. */
const oneDay = (day: number) => {
  const workingDay = WorkingDay.make(day);
  return { fromDay: workingDay, toDay: workingDay };
};

/** The `cost` export of one working day. */
export class CostQuery extends Query.Service<CostQuery>()("@kernel/web/cost/CostQuery", {
  args: { day: Schema.Int },
  success: CostExport,
  error: Failure,
  staleTime: "Infinity",
  tags: [RecordExports],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient;
      return ({ day }) =>
        client.recordExport.cost({ query: oneDay(day) }).pipe(settleRead(projectFailure, () => Failure.Unexpected()));
    }),
  );
}

/** The cost of each question of one working day: the `energy` export's `perQuestion`, as sent. */
export class QuestionCostQuery extends Query.Service<QuestionCostQuery>()("@kernel/web/cost/QuestionCostQuery", {
  args: { day: Schema.Int },
  success: Schema.Array(QuestionCost),
  error: Failure,
  staleTime: "Infinity",
  tags: [RecordExports],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient;
      return ({ day }) =>
        client.recordExport.energy({ query: oneDay(day) }).pipe(
          Effect.map((energy) => energy.perQuestion),
          settleRead(projectFailure, () => Failure.Unexpected()),
        );
    }),
  );
}
