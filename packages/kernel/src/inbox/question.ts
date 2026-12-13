/**
 * The `Question` handler of the Inbox (story 69, REQ-311, REQ-359, AD-21 rule 1, INV-17; story 71, REQ-322): mints the
 * question id (UUID v7), appends `QuestionReceived` with the principal as the asker, its role and the text, then starts
 * `question@1` keyed by that id without waiting for it, and answers the id. The server calls no model.
 *
 * The daily question limit (story 71, REQ-322, PoC defaults): a person may send `questionsPerDay` questions (30 by
 * default) in one real day. The real day is the UTC day of `DateTime.now`, read by `utcDayOf`, the daily cap's own
 * function (not the working day: a simulated drill runs many working days in one real day), so the limit resets at
 * 00:00 UTC (03:00 in Istanbul). The day's questions are the asker's `QuestionReceived` whose `recorded_at` falls in
 * it (never SQL `now()`, so a test on `TestClock` holds).
 *
 * The count, the setting's read and the append are one transaction under a per-asker advisory lock
 * (`pg_advisory_xact_lock(hashtext('question:' || asker))`), so two concurrent questions at the limit's last place
 * cannot both pass. At `count >= limit` the question is refused `QuestionPastDailyLimit` (field-free; the API answers
 * 429) and nothing is appended. Record's own transaction becomes a savepoint inside it. The workflow starts only after
 * the commit: its `plan` reads `QuestionReceived`.
 */
import { Db } from "@kernel/db/Db";
import { events } from "@kernel/db/schema/record";
import { RoleRefused } from "@kernel/domain/api/errors";
import type { Principal } from "@kernel/domain/api/session";
import { QuestionPastDailyLimit } from "@kernel/domain/errors";
import type { QuestionReceived } from "@kernel/domain/events/question";
import { QuestionId } from "@kernel/domain/ids";
import { and, count, eq, gte, lt, sql } from "drizzle-orm";
import { Cause, DateTime, Effect } from "effect";
import { utcDayOf } from "../gateway/dailyCap.js";
import { EventRefused, RecordUnavailable } from "../record/errors.js";
import type { PackEvent } from "../record/projection.js";
import { Record } from "../record/Record.js";
import { Settings } from "../settings/Settings.js";
import { questionWorkflow } from "../workflows/question/question.js";
import type { Accepted } from "./job.js";

/** The decoded `Question` message. */
export interface QuestionMessage {
  readonly _tag: "Question";
  readonly text: string;
}

/**
 * The handler's one narrowing point to the database: its own tag and Record's pass through, an interruption stays
 * one, and every other failure or defect becomes `RecordUnavailable` with its cause dropped (a Drizzle error holds
 * bound parameters).
 */
const seal = <A, E, R>(
  self: Effect.Effect<A, E, R>,
): Effect.Effect<A, QuestionPastDailyLimit | EventRefused | RecordUnavailable, R> =>
  Effect.catchCause(self, (cause): Effect.Effect<never, QuestionPastDailyLimit | EventRefused | RecordUnavailable> => {
    if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
    for (const reason of cause.reasons) {
      if (
        Cause.isFailReason(reason) &&
        (reason.error instanceof QuestionPastDailyLimit ||
          reason.error instanceof EventRefused ||
          reason.error instanceof RecordUnavailable)
      ) {
        return Effect.fail(reason.error);
      }
    }
    return Effect.fail(new RecordUnavailable());
  });

/**
 * Takes one `Question` from an employee or an operator (the role check is the Inbox's, `roles.ts`): counts the
 * asker's questions of the real day and appends, in one transaction; then starts the workflow with
 * `{ discard: true }` and answers the question id.
 */
export const acceptQuestion = (message: QuestionMessage, principal: Principal) =>
  Effect.gen(function* () {
    // `roles.ts` admits employee and operator only; a finance principal is refused here too (AD-21 rule 1).
    const role = principal.role;
    if (role === "finance") return yield* new RoleRefused();
    const db = yield* Db;
    const record = yield* Record;
    const settings = yield* Settings;
    const asker = principal.userId;
    const questionId = QuestionId.make(Bun.randomUUIDv7());
    const event: QuestionReceived = { _tag: "QuestionReceived", questionId, asker, role, text: message.text };
    yield* seal(
      Effect.suspend(() =>
        db.transaction(() =>
          Effect.gen(function* () {
            yield* db.execute(sql`select pg_advisory_xact_lock(hashtext(${`question:${asker}`}))`);
            const { questionsPerDay } = yield* settings.values;
            const [start, end] = utcDayOf(yield* DateTime.now);
            const [row] = yield* db
              .select({ asked: count() })
              .from(events)
              .where(
                and(
                  eq(events.type, "QuestionReceived"),
                  sql`${events.payload}->>'asker' = ${asker}`,
                  gte(events.recordedAt, start),
                  lt(events.recordedAt, end),
                ),
              );
            if ((row?.asked ?? 0) >= questionsPerDay) return yield* new QuestionPastDailyLimit();
            // A documented narrowing: Record validates the event against the pack's events before storing it.
            yield* record.append({ event: event as PackEvent });
          }),
        ),
      ),
    );
    yield* questionWorkflow.execute({ questionId }, { discard: true });
    const accepted: Accepted = { questionId };
    return accepted;
  });
