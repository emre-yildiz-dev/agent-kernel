/**
 * The seen lookup of walk step 5 (story 17, REQ-510, architecture 1.6.6): has the job's seen key (the receipt pack's
 * merchant) been seen before? Read-only. The `level` step records the answer only through `LevelChosen.triggers` (the
 * pack's unseen trigger fires or not), so a rerun never asks again and `replay@1` (story 49) reuses the original's.
 */
import { Db } from "@kernel/db/Db";
import { events } from "@kernel/db/schema/record";
import type { JobId } from "@kernel/domain/ids";
import type { DomainPack } from "@kernel/domain/pack";
import { and, eq, exists, lt, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Effect, Exit, Schema } from "effect";
import { unavailable } from "../record/errors.js";

const checked = alias(events, "checked");
const decided = alias(events, "decided");
const received = alias(events, "received");

/**
 * THE seen rule: true when an EARLIER job (its `JobReceived` at a lower position than `position`)
 *
 * - has verified fields with the same key: a live extraction `RunEnded` (purpose `live`) with a proposal whose run has a
 *   `FieldChecked{passed: true}` (either level), and `pack.seenKey` of that proposal equals `key`; and
 * - already has a `DecisionIssued` in the record (either level, either outcome) when this lookup reads it.
 *
 * Fields that failed their field check never make a key seen, and a job that is not decided yet does not either: ten
 * jobs of a new merchant arriving together stay unseen until one of them is decided. A proposal that does not decode
 * against the pack's extraction proposal is skipped. A database failure is `RecordUnavailable`, its cause dropped.
 */
export const seenEarlier = (a: {
  readonly jobId: JobId;
  readonly position: number;
  readonly key: string;
  readonly pack: DomainPack;
}) =>
  unavailable(
    Effect.gen(function* () {
      const db = yield* Db;
      const rows = yield* db
        .select({ payload: events.payload })
        .from(events)
        .where(
          and(
            eq(events.type, "RunEnded"),
            ne(events.jobId, a.jobId),
            sql`${events.payload}->>'identity' = ${a.pack.schemas.extraction.name}`,
            sql`${events.payload}->'ending'->>'_tag' = 'Proposed'`,
            sql`${events.payload}->>'purpose' = 'live'`,
            exists(
              db
                .select({ one: sql`1` })
                .from(checked)
                .where(
                  and(
                    eq(checked.type, "FieldChecked"),
                    eq(checked.jobId, events.jobId),
                    sql`${checked.payload}->>'runId' = ${events.payload}->>'runId'`,
                    sql`(${checked.payload}->>'passed')::boolean`,
                  ),
                ),
            ),
            exists(
              db
                .select({ one: sql`1` })
                .from(decided)
                .where(and(eq(decided.type, "DecisionIssued"), eq(decided.jobId, events.jobId))),
            ),
            exists(
              db
                .select({ one: sql`1` })
                .from(received)
                .where(
                  and(
                    eq(received.type, "JobReceived"),
                    eq(received.jobId, events.jobId),
                    lt(received.position, a.position),
                  ),
                ),
            ),
          ),
        );
      // A documented narrowing: a pack's Schemas need no services.
      const decode = Schema.decodeUnknownExit(
        Schema.toCodecJson(a.pack.schemas.extraction.proposal) as unknown as Schema.ConstraintCodec<unknown, unknown>,
      );
      return rows.some((row) => {
        const proposal = (row.payload as { readonly ending?: { readonly proposal?: unknown } }).ending?.proposal;
        const fields = decode(proposal);
        return Exit.isSuccess(fields) && a.pack.seenKey(fields.value) === a.key;
      });
    }),
  );
