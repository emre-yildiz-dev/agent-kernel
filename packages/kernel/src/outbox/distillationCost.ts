/**
 * The distillation rows of the `energy` export (story 59, REQ-285, AD-9, INV-9): the cost of the distiller's calls per
 * kind, reported beside energy per decision and never part of it. A distiller call carries a `Distillation` subject
 * and no job, so `energyOfJobs` (`rules/energy.ts`), which reads the events of jobs only, never reads it; nothing here
 * feeds it. The replays a distillation starts are job calls and stay in their jobs' replay energy.
 *
 * - `distillationCallsBetween(fromDay, toDay)`: ONE query. Every call whose `ModelCallStarted.subject` is a
 *   `Distillation`, joined to its distillation's `DistillationStarted` (working day in `[fromDay, toDay]`, which names
 *   the kind) and left-joined to its `ModelCallMetered`, in distillation order, then call order.
 * - `distillationCostsOf(rows)`: pure. One row per kind: the sum, through `addEnergy`, of its calls metered with
 *   `providerReported` and a cost; the least trusted label wins and `priceListVersionId` names the first list. A call
 *   without a provider report is unpriced: in no sum, counted in `unpricedCalls`. A kind with no priced call has no
 *   row.
 *
 * @module
 */
import { Db } from "@kernel/db/Db";
import { events } from "@kernel/db/schema/record";
import type { DistillationEnergy } from "@kernel/domain/messages/out/exports/energy";
import type { Money } from "@kernel/domain/numbers";
import type { Kind } from "@kernel/domain/vocabulary";
import { and, asc, between, eq, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Effect } from "effect";
import { unavailable } from "../record/errors.js";
import { addEnergy, fromMoney, type LabelledEnergy, moneyOfEnergy, noEnergy } from "../rules/energy.js";

/** One distiller call as the read hands it: its distillation's kind and the call's metering, if any. */
export interface DistillationCallRow {
  readonly kind: string;
  /** The call's `ModelCallMetered` payload, or null when it was never metered. */
  readonly metered: { readonly cost?: Money; readonly providerReported?: boolean } | null;
}

/** The distillation rows, and the distiller calls left out of them for want of a provider report. */
export interface DistillationCosts {
  readonly distillation: ReadonlyArray<DistillationEnergy>;
  readonly unpricedCalls: number;
}

/** One row per kind with a priced call, in the order of the rows, and the count of unpriced calls. Pure. */
export const distillationCostsOf = (rows: ReadonlyArray<DistillationCallRow>): DistillationCosts => {
  const groups = new Map<string, LabelledEnergy>();
  let unpricedCalls = 0;
  for (const row of rows) {
    const energy = groups.get(row.kind) ?? noEnergy;
    groups.set(row.kind, energy);
    const cost = row.metered?.cost;
    if (row.metered?.providerReported !== true || cost === undefined) {
      unpricedCalls += 1;
      continue;
    }
    groups.set(row.kind, addEnergy(energy, fromMoney(cost)));
  }
  const distillation = [...groups.entries()].flatMap(([kind, energy]): Array<DistillationEnergy> => {
    const cost = moneyOfEnergy(energy);
    if (cost === undefined) return [];
    return [{ kind: kind as Kind, energy: cost }];
  });
  return { distillation, unpricedCalls };
};

const started = alias(events, "started");
const metered = alias(events, "metered");

/** Every distiller call of a distillation started in `[fromDay, toDay]`, whatever the call's own day. One query. */
export const distillationCallsBetween = (fromDay: number, toDay: number) =>
  unavailable(
    Effect.gen(function* () {
      const db = yield* Db;
      const read = yield* db
        .select({ kind: sql<string>`${started.payload}->>'kind'`, metered: metered.payload })
        .from(events)
        .innerJoin(
          started,
          and(
            eq(started.type, "DistillationStarted"),
            sql`${started.payload}->>'distillationId' = ${events.payload}->'subject'->>'distillationId'`,
            between(started.workingDay, fromDay, toDay),
          ),
        )
        .leftJoin(metered, and(eq(metered.callId, events.callId), eq(metered.type, "ModelCallMetered")))
        .where(and(eq(events.type, "ModelCallStarted"), sql`${events.payload}->'subject'->>'_tag' = 'Distillation'`))
        .orderBy(asc(started.position), asc(events.position));
      return read.map(
        (row): DistillationCallRow => ({ kind: row.kind, metered: row.metered as DistillationCallRow["metered"] }),
      );
    }),
  );

/** The distillation rows over `[fromDay, toDay]`. One query. */
export const distillationCostsBetween = (fromDay: number, toDay: number) =>
  Effect.map(distillationCallsBetween(fromDay, toDay), distillationCostsOf);
