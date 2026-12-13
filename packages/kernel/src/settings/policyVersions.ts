/**
 * The policy's writer (story 36, REQ-158, INV-2, INV-13, AD-13): the only writer of `settings.policy_versions`. A
 * `PolicyVersion` from an operator is stored as one row and one `PolicyVersionStored` event, in one transaction:
 * Record's own transaction becomes a savepoint inside it, so a failed append rolls the row back too. The working day
 * and `received_at` come from the Calendar (INV-15). The bootstrap's fixture policy stays a `policy` operator change
 * (REQ-270); `Settings.layer` serves it only until the first row here exists.
 *
 * The two reads `Settings.layer` needs, the newest row and a row by id, take the `Db` they run on, as `latestApplied`
 * does.
 */
import { Db, type DbShape } from "@kernel/db/Db";
import { policyVersions } from "@kernel/db/schema/settings";
import { PolicyVersionId } from "@kernel/domain/ids";
import type { Actor } from "@kernel/domain/vocabulary";
import { desc, eq } from "drizzle-orm";
import { Cause, DateTime, Effect, Schema } from "effect";
import { Calendar } from "../calendar/Calendar.js";
import { Pack } from "../pack.js";
import { EventRefused, RecordUnavailable } from "../record/errors.js";
import { Record } from "../record/Record.js";
import { SettingsUnavailable } from "./errors.js";
import { settingCodecOf } from "./settingNames.js";

export type StorePolicyVersionError = EventRefused | RecordUnavailable | SettingsUnavailable;

/**
 * The writer's one narrowing point: Record's tags pass through, an interruption stays one, and every other failure or
 * defect becomes `SettingsUnavailable` with its cause dropped (a Drizzle error holds bound parameters).
 */
const seal = <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, StorePolicyVersionError, R> =>
  Effect.catchCause(self, (cause): Effect.Effect<never, StorePolicyVersionError> => {
    if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
    for (const reason of cause.reasons) {
      if (
        Cause.isFailReason(reason) &&
        (reason.error instanceof EventRefused || reason.error instanceof RecordUnavailable)
      ) {
        return Effect.fail(reason.error);
      }
    }
    return Effect.fail(new SettingsUnavailable());
  });

/** The party key of an actor: `user:<uuid>` for a person, `bootstrap` for the bootstrap command. */
const partyOf = (by: Actor): string => (by === "bootstrap" ? "bootstrap" : `user:${by}`);

/**
 * Stores `policy` (the pack's policy content, already decoded) as a new policy version sent by `by`, and appends
 * `PolicyVersionStored`, in one transaction. Returns the new version's id.
 */
export const storePolicyVersion = (policy: unknown, by: Actor) =>
  seal(
    Effect.gen(function* () {
      const db = yield* Db;
      const record = yield* Record;
      const calendar = yield* Calendar;
      const pack = yield* Pack;
      const content = (yield* Schema.encodeUnknownEffect(settingCodecOf(pack, "policy"))(policy)) as Schema.Json;
      const policyVersionId = PolicyVersionId.make(Bun.randomUUIDv7());
      yield* db.transaction(() =>
        Effect.gen(function* () {
          const workingDay = yield* calendar.workingDay;
          const now = yield* calendar.now;
          yield* db.insert(policyVersions).values({
            id: policyVersionId,
            content,
            sentBy: partyOf(by),
            workingDay,
            receivedAt: DateTime.toDateUtc(now),
          });
          yield* record.append({
            event: { _tag: "PolicyVersionStored", policyVersionId, by, policy } as never,
          });
        }),
      );
      return policyVersionId;
    }),
  );

/** The newest stored policy version, by `received_at` then id, or undefined when none was sent. */
export const latestPolicyVersionRow = (db: DbShape) =>
  Effect.map(
    db.select().from(policyVersions).orderBy(desc(policyVersions.receivedAt), desc(policyVersions.id)).limit(1),
    (rows) => rows[0],
  );

/** The stored policy version with this id, or undefined. */
export const policyVersionRow = (db: DbShape, id: PolicyVersionId) =>
  Effect.map(db.select().from(policyVersions).where(eq(policyVersions.id, id)), (rows) => rows[0]);
