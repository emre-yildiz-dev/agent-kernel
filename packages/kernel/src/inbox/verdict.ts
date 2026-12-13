/**
 * The `FinanceVerdict` handler of the Inbox (story 40, REQ-169, REQ-170, INV-11, INV-17, AD-11, AD-14). Finance judges
 * a job of its queue: a job named in a recorded `QueueDrawn`, with or without an issued decision (a handed-off golden
 * job is judged too: its verdict is the right answer a replay is compared with). The handler appends
 * `VerdictReceived` with the principal as judge, never a payload field; then, when the job has an issued outcome and
 * the outcome rule calls the verdict a reversal, `DecisionReversed`. A reversal is a correction after the outcome,
 * never a second `DecisionIssued` (AD-4).
 *
 * `judgeable` is the one check. It refuses a job named in no `QueueDrawn` (an unknown job included) and a job that
 * already carries a `VerdictReceived` (double judging is deferred). A refusal appends nothing.
 *
 * The appends, with the judged-pool row their projection writes, are one transaction: Record's own transaction becomes
 * a savepoint inside it (as in `memory/Reviews.ts`), so a failed `DecisionReversed` rolls `VerdictReceived` back and a
 * resend is taken. The check is read before that transaction: two verdicts sent at the same moment can both pass it.
 */
import { Db } from "@kernel/db/Db";
import { events } from "@kernel/db/schema/record";
import { VerdictRefused } from "@kernel/domain/errors";
import type { JobId } from "@kernel/domain/ids";
import { and, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { Pack } from "../pack.js";
import { narrow, unavailable } from "../record/errors.js";
import type { StoredEvent } from "../record/projection.js";
import { Record } from "../record/Record.js";
import { outcome } from "../rules/outcome.js";
import type { HandlerContext } from "./dispatch.js";
import type { Accepted } from "./job.js";

/** The job is in no recorded queue draw, is unknown, or already carries a verdict. Nothing was appended. */
export { VerdictRefused };

/** The decoded `FinanceVerdict` message: its verdict is one of the pack's outcomes, its form the pack's form. */
export interface FinanceVerdictMessage {
  readonly _tag: "FinanceVerdict";
  readonly jobId: JobId;
  readonly verdict: string;
  readonly form: unknown;
}

/** What a judgeable job carries into the verdict: its last issued outcome, if it has one. */
export interface Judgeable {
  readonly issued?: string;
}

/**
 * The one check: a job is judgeable when it was received, a recorded queue draw names it, and it carries no verdict
 * yet. Returns the job's last issued outcome, if any, or the refusal.
 */
export const judgeable = (
  stored: ReadonlyArray<StoredEvent>,
  queued: boolean,
): { readonly _tag: "Judgeable"; readonly judgeable: Judgeable } | VerdictRefused => {
  if (!queued) return new VerdictRefused();
  if (!stored.some((s) => s.type === "JobReceived")) return new VerdictRefused();
  if (stored.some((s) => s.type === "VerdictReceived")) return new VerdictRefused();
  const issued = stored.filter((s) => s.type === "DecisionIssued").at(-1)?.event as
    | { readonly outcome: string }
    | undefined;
  return { _tag: "Judgeable", judgeable: issued === undefined ? {} : { issued: issued.outcome } };
};

/** Whether a recorded `QueueDrawn` names the job among its items. `QueueDrawn` is stored with no job id. */
const inQueue = (jobId: JobId) =>
  unavailable(
    Effect.gen(function* () {
      const db = yield* Db;
      const rows = yield* db
        .select({ id: events.id })
        .from(events)
        .where(
          and(
            eq(events.type, "QueueDrawn"),
            sql`${events.payload} -> 'items' @> ${JSON.stringify([{ jobId }])}::jsonb`,
          ),
        )
        .limit(1);
      return rows.length > 0;
    }),
  );

/** Takes one `FinanceVerdict` from `principal`: checks, appends the verdict, maybe the reversal, answers the job id. */
export const acceptVerdict = (message: FinanceVerdictMessage, { principal }: HandlerContext) =>
  Effect.gen(function* () {
    const pack = yield* Pack;
    const record = yield* Record;
    const { jobId, verdict, form } = message;

    const checked = judgeable(yield* record.eventsOfJob(jobId), yield* inQueue(jobId));
    if (checked._tag === "VerdictRefused") return yield* checked;
    const { issued } = checked.judgeable;

    const db = yield* Db;
    yield* narrow(
      db.transaction(() =>
        Effect.gen(function* () {
          yield* record.append({
            event: { _tag: "VerdictReceived", jobId, judge: principal.userId, verdict, form } as never,
          });
          if (issued === undefined) return;
          // A documented narrowing: both values decoded against the pack's outcome set.
          const judged = outcome(pack, issued as never, verdict as never);
          if (judged._tag !== "Reversed") return;
          yield* record.append({
            event: { _tag: "DecisionReversed", jobId, issued: judged.issued, judged: judged.judged } as never,
          });
        }),
      ),
    );
    const accepted: Accepted = { jobId };
    return accepted;
  });
