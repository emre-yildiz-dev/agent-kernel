/**
 * The question rows of the `energy` export (story 71, REQ-320, AD-21 rule 8, INV-9): the cost of each question,
 * reported beside energy per decision and never part of it. Question calls carry the purpose `question` and a
 * `Question` subject, so `energyOfJobs` (`rules/energy.ts`) never reads them; nothing here feeds it.
 *
 * - `questionCallsBetween(fromDay, toDay)`: ONE query. Every call whose `ModelCallStarted` has the purpose `question`,
 *   joined to its question's `QuestionReceived` (working day in `[fromDay, toDay]`) and left-joined to its
 *   `ModelCallMetered`, in question order, then call order. A question is selected by its `QuestionReceived` day only:
 *   its calls are read whatever their own working day, so a call started or metered after a day advance stays in it.
 * - `questionCostsOf(rows)`: pure. One row per question, keyed to its `QuestionReceived` day, so a question whose calls
 *   straddle a day advance is never split. Its `cost` is the sum, through `addEnergy`, of its calls metered with
 *   `providerReported` and a cost: the least trusted label wins; `priceListVersionId` names the first list and
 *   `priceListVersionIds` lists them all when there are several.
 * - A call without a provider report (never metered, metered without a cost or a report, or failed, as a
 *   daily-cap refusal) is unpriced: it is in no sum and counted in `unpricedCalls`. A question with no priced call has
 *   no row; its calls are counted there, as story 30 does for jobs.
 *
 * @module
 */
import { Db } from "@kernel/db/Db";
import { events } from "@kernel/db/schema/record";
import type { PriceListVersionId, QuestionId } from "@kernel/domain/ids";
import type { QuestionCost } from "@kernel/domain/messages/out/exports/energy";
import type { Money } from "@kernel/domain/numbers";
import type { WorkingDay } from "@kernel/domain/vocabulary";
import { and, asc, between, eq, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Effect } from "effect";
import { unavailable } from "../record/errors.js";
import { addEnergy, fromMoney, type LabelledEnergy, moneyOfEnergy, noEnergy } from "../rules/energy.js";

/** One question call as the read hands it: its question, the question's day, and the call's metering, if any. */
export interface QuestionCallRow {
  readonly questionId: string;
  /** The working day of the question's `QuestionReceived`. */
  readonly workingDay: number;
  /** The call's `ModelCallMetered` payload, or null when it was never metered. */
  readonly metered: { readonly cost?: Money; readonly providerReported?: boolean } | null;
}

/** The question rows, and the question calls left out of them for want of a provider report. */
export interface QuestionCosts {
  readonly perQuestion: ReadonlyArray<QuestionCost>;
  readonly unpricedCalls: number;
}

interface Group {
  readonly questionId: string;
  readonly workingDay: number;
  energy: LabelledEnergy;
}

/** One row per question with a priced call, in the order of the rows, and the count of unpriced calls. Pure. */
export const questionCostsOf = (rows: ReadonlyArray<QuestionCallRow>): QuestionCosts => {
  const groups = new Map<string, Group>();
  let unpricedCalls = 0;
  for (const row of rows) {
    let group = groups.get(row.questionId);
    if (group === undefined) {
      group = { questionId: row.questionId, workingDay: row.workingDay, energy: noEnergy };
      groups.set(row.questionId, group);
    }
    const cost = row.metered?.cost;
    if (row.metered?.providerReported !== true || cost === undefined) {
      unpricedCalls += 1;
      continue;
    }
    group.energy = addEnergy(group.energy, fromMoney(cost));
  }
  const perQuestion = [...groups.values()].flatMap(({ questionId, workingDay, energy }): Array<QuestionCost> => {
    const cost = moneyOfEnergy(energy);
    if (cost === undefined) return [];
    const several: { priceListVersionIds?: ReadonlyArray<PriceListVersionId> } =
      energy.priceListVersionIds.length > 1 ? { priceListVersionIds: energy.priceListVersionIds } : {};
    return [{ questionId: questionId as QuestionId, cost, workingDay: workingDay as WorkingDay, ...several }];
  });
  return { perQuestion, unpricedCalls };
};

const received = alias(events, "received");
const metered = alias(events, "metered");

/** Every question call of a question received in `[fromDay, toDay]`, whatever the call's own day. One query. */
export const questionCallsBetween = (fromDay: number, toDay: number) =>
  unavailable(
    Effect.gen(function* () {
      const db = yield* Db;
      const read = yield* db
        .select({
          questionId: sql<string>`${received.payload}->>'questionId'`,
          workingDay: received.workingDay,
          metered: metered.payload,
        })
        .from(events)
        .innerJoin(
          received,
          and(
            eq(received.type, "QuestionReceived"),
            sql`${received.payload}->>'questionId' = ${events.payload}->'subject'->>'questionId'`,
            between(received.workingDay, fromDay, toDay),
          ),
        )
        .leftJoin(metered, and(eq(metered.callId, events.callId), eq(metered.type, "ModelCallMetered")))
        .where(and(eq(events.type, "ModelCallStarted"), sql`${events.payload}->>'purpose' = 'question'`))
        .orderBy(asc(received.position), asc(events.position));
      return read.map(
        (row): QuestionCallRow => ({
          questionId: row.questionId,
          workingDay: row.workingDay,
          metered: row.metered as QuestionCallRow["metered"],
        }),
      );
    }),
  );

/** The question rows over `[fromDay, toDay]`. One query. */
export const questionCostsBetween = (fromDay: number, toDay: number) =>
  Effect.map(questionCallsBetween(fromDay, toDay), questionCostsOf);
