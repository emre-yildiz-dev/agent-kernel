/**
 * The `Override` handler of the Inbox, and the `Confirm` handler that confirms a restoring override (story 87; REQ-202,
 * REQ-465, REQ-466, REQ-467; INV-11, INV-13, INV-14, INV-17; AD-11, AD-13, AD-17). The operator is the principal from
 * the session, never a payload field. The role check (operator only) and the decode come before, in `Inbox.accept`.
 *
 * - An un-earn (`earned: false`) appends `KindOverridden` at once: un-earning is the safe direction, so one operator
 *   suffices and no operator-change row is stored.
 * - A restore (`earned: true`) loosens a check, so a second operator confirms it, as for settings (AD-13). It is stored
 *   as a proposed `settings.operator_changes` row with setting `override`, value `{kind, earned: true}`, the reason as
 *   its why and `loosens` true, with `OperatorChangeProposed`, in one transaction; it is answered `ConfirmationMissing`
 *   after the commit, so the answer does not roll the proposal back. `override` is not a setting name: `Propose`
 *   refuses it as `UnknownSetting`, and `Settings.values` ignores the row. The settings log lists it, so the second
 *   operator finds its change id there.
 * - A `Confirm` of an `override` row is taken here; every other `Confirm`, and one that names no row, goes to story
 *   60's `acceptConfirm` unchanged. The confirmation row, `OperatorChangeConfirmed`, the apply (`applied_at`) and
 *   `KindOverridden` with `OperatorChangeApplied` are ONE transaction. PostgreSQL alone refuses a self-confirmation
 *   (`ConfirmerIsProposer`).
 *
 * A restore is refused as `OverrideNotEarnable` unless the live version's signed promotion names the kind: the `ladder`
 * rule's `signed` set over the record's ladder events, read at propose and again inside the confirm transaction, so a
 * signing that changed in between rolls the confirm back and leaves the row proposed.
 */
import { Db } from "@kernel/db/Db";
import { events } from "@kernel/db/schema/record";
import { confirmations, operatorChanges } from "@kernel/db/schema/settings";
import { OverrideNotEarnable, OverrideStale } from "@kernel/domain/errors";
import { OperatorChangeId, UserId } from "@kernel/domain/ids";
import type { Override } from "@kernel/domain/messages/in/humanVerdict";
import type { Confirm } from "@kernel/domain/messages/in/operatorChange";
import { Kind } from "@kernel/domain/vocabulary";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { Cause, DateTime, Effect, Schema } from "effect";
import { Calendar } from "../calendar/Calendar.js";
import { EventRefused, RecordUnavailable } from "../record/errors.js";
import { ladderEventTypes } from "../record/ladder.js";
import { Record } from "../record/Record.js";
import type { RecordedEvent } from "../rules/judgedPool.js";
import { ladder } from "../rules/ladder.js";
import {
  ChangeAlreadyApplied,
  ChangeNotFound,
  ConfirmationMissing,
  ConfirmerIsProposer,
  SettingsUnavailable,
} from "../settings/errors.js";
import { namesSelfConfirmation } from "../settings/OperatorChanges.js";
import type { HandlerContext } from "./dispatch.js";
import type { Accepted } from "./job.js";
import { acceptConfirm } from "./operatorChange.js";

/** The name an override's operator-change row carries. Not a setting name. */
export const overrideSetting = "override";

/** The value of an `override` row: a restore of one kind. */
const OverrideValue = Schema.Struct({ kind: Kind, earned: Schema.Literal(true) });

type Passed =
  | OverrideNotEarnable
  | OverrideStale
  | ConfirmationMissing
  | ConfirmerIsProposer
  | ChangeNotFound
  | ChangeAlreadyApplied
  | EventRefused
  | RecordUnavailable;

const passes = (error: unknown): error is Passed =>
  error instanceof OverrideNotEarnable ||
  error instanceof OverrideStale ||
  error instanceof ConfirmationMissing ||
  error instanceof ConfirmerIsProposer ||
  error instanceof ChangeNotFound ||
  error instanceof ChangeAlreadyApplied ||
  error instanceof EventRefused ||
  error instanceof RecordUnavailable;

/**
 * This file's one narrowing point: its own tags and Record's pass through, PostgreSQL's refusal of a self-confirmation
 * becomes `ConfirmerIsProposer`, an interruption stays one, and every other failure or defect becomes
 * `SettingsUnavailable` with its cause dropped (a Drizzle error holds bound parameters).
 */
const seal = <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, Extract<E, Passed> | SettingsUnavailable, R> =>
  Effect.catchCause(self, (cause): Effect.Effect<never, Extract<E, Passed> | SettingsUnavailable> => {
    if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
    if (namesSelfConfirmation(cause)) return Effect.fail(new ConfirmerIsProposer() as Extract<E, Passed>);
    for (const reason of cause.reasons) {
      if (Cause.isFailReason(reason) && passes(reason.error)) {
        return Effect.fail(reason.error as Extract<E, Passed>);
      }
    }
    return Effect.fail(new SettingsUnavailable());
  });

/** The party key of a person: `user:<uuid>`. */
const partyOf = (who: UserId): string => `user:${who}`;

/** One ladder event as the record holds it: its position, its working day and its encoded payload. */
interface PositionedEvent extends RecordedEvent {
  readonly position: number;
}

/** Every ladder event of the record, in record order. */
const ladderEvents = Effect.gen(function* () {
  const db = yield* Db;
  const rows = yield* db
    .select({ position: events.position, workingDay: events.workingDay, payload: events.payload })
    .from(events)
    .where(inArray(events.type, [...ladderEventTypes]))
    .orderBy(asc(events.position));
  // The rule reads each payload's `_tag` and fields; a payload is the encoded event.
  return rows.map(
    (row): PositionedEvent => ({
      position: row.position,
      workingDay: row.workingDay,
      event: row.payload as { readonly _tag: string },
    }),
  );
});

/** The working day the ladder is read as of: the later of the Calendar's day and the last event's. */
const asOfFor = (recorded: ReadonlyArray<RecordedEvent>, today: number): number =>
  recorded.reduce((max: number, { workingDay }) => Math.max(max, workingDay), today);

/** The kinds the live version's signed promotion names: the `ladder` rule over every ladder event in record order. */
const signedKinds = Effect.gen(function* () {
  const calendar = yield* Calendar;
  const recorded = yield* ladderEvents;
  return ladder(recorded, asOfFor(recorded, yield* calendar.workingDay)).signed;
});

/**
 * Whether a restore of `kind` proposed at record position `proposedAt` is stale when it is confirmed (story 87, the
 * orchestrator's ruling of 2026-12-13, as story 23's apply judges a change again against the value it replaces): a
 * `KindDemoted` or an un-earning `KindOverridden` of the kind was recorded after the proposal, or the live version
 * changed since. A stale restore is never applied; the operator proposes again. Pure: values in, a value out.
 */
export const restoreIsStale = (
  recorded: ReadonlyArray<PositionedEvent>,
  proposedAt: number,
  kind: string,
  asOf: number,
): boolean => {
  const before = recorded.filter((e) => e.position < proposedAt);
  if (ladder(before, asOf).liveVersion !== ladder(recorded, asOf).liveVersion) return true;
  return recorded.some(({ position, event }) => {
    if (position <= proposedAt) return false;
    const fields = event as { readonly _tag: string; readonly kind?: unknown; readonly earned?: unknown };
    if (fields.kind !== kind) return false;
    return fields._tag === "KindDemoted" || (fields._tag === "KindOverridden" && fields.earned === false);
  });
};

/** Takes one `Override` from `principal`: an un-earn is appended at once; a restore waits for a second operator. */
export const acceptOverride = (message: Override, { principal }: HandlerContext) =>
  seal(
    Effect.gen(function* () {
      const db = yield* Db;
      const record = yield* Record;
      const calendar = yield* Calendar;
      if (!message.earned) {
        yield* record.append({
          event: {
            _tag: "KindOverridden",
            kind: message.kind,
            earned: false,
            by: principal.userId,
            reason: message.reason,
          },
        });
        const accepted: Accepted = {};
        return accepted;
      }
      const value = Schema.encodeSync(OverrideValue)({ kind: message.kind, earned: true });
      yield* db.transaction(() =>
        Effect.gen(function* () {
          if (!(yield* signedKinds).has(message.kind)) return yield* new OverrideNotEarnable();
          const changeId = OperatorChangeId.make(Bun.randomUUIDv7());
          yield* db.insert(operatorChanges).values({
            id: changeId,
            setting: overrideSetting,
            value,
            proposer: partyOf(principal.userId),
            why: message.reason,
            loosens: true,
            workingDay: yield* calendar.workingDay,
            proposedAt: DateTime.toDateUtc(yield* calendar.now),
          });
          yield* record.append({
            event: {
              _tag: "OperatorChangeProposed",
              changeId,
              setting: overrideSetting,
              value,
              who: principal.userId,
              why: message.reason,
            },
          });
        }),
      );
      // After the commit: the proposal stays stored, waiting for a second operator.
      return yield* new ConfirmationMissing();
    }),
  );

/** Confirms and applies one `override` row as `who`, in one transaction. */
const confirmOverride = (message: Confirm, who: UserId) =>
  seal(
    Effect.gen(function* () {
      const db = yield* Db;
      const record = yield* Record;
      const calendar = yield* Calendar;
      yield* db.transaction(() =>
        Effect.gen(function* () {
          // The alarm's lock: no ladder event is appended between the stale check below and this commit.
          yield* db.execute(sql`LOCK TABLE record.events IN SHARE ROW EXCLUSIVE MODE`);
          // Locks the row, so two confirms of one change cannot both pass.
          const rows = yield* db
            .select()
            .from(operatorChanges)
            .where(eq(operatorChanges.id, message.changeId))
            .for("update");
          const row = rows[0];
          if (row === undefined) return yield* new ChangeNotFound();
          if (row.appliedAt !== null) return yield* new ChangeAlreadyApplied();
          // PostgreSQL refuses a confirmer who is the proposer (`confirmations_confirmer_is_not_proposer`): no check
          // here stands in for it.
          yield* db.insert(confirmations).values({
            changeId: message.changeId,
            proposer: row.proposer,
            confirmer: partyOf(who),
            why: message.why,
            confirmedAt: DateTime.toDateUtc(yield* calendar.now),
          });
          yield* record.append({
            event: { _tag: "OperatorChangeConfirmed", changeId: message.changeId, confirmer: who, why: message.why },
          });
          // A stored row that does not decode, or whose proposer is not a person, fails; the seal narrows it.
          const override = yield* Schema.decodeUnknownEffect(OverrideValue)(row.value);
          const proposer = yield* Schema.decodeUnknownEffect(UserId)(row.proposer.replace(/^user:/, ""));
          if (!(yield* signedKinds).has(override.kind)) return yield* new OverrideNotEarnable();
          // Judged again against the ladder as it is now: the proposal's position is its `OperatorChangeProposed`.
          const [proposed] = yield* db
            .select({ position: events.position })
            .from(events)
            .where(
              and(eq(events.type, "OperatorChangeProposed"), sql`${events.payload}->>'changeId' = ${message.changeId}`),
            );
          if (proposed === undefined) return yield* Effect.die(new SettingsUnavailable());
          const recorded = yield* ladderEvents;
          const asOf = asOfFor(recorded, yield* calendar.workingDay);
          if (restoreIsStale(recorded, proposed.position, override.kind, asOf)) return yield* new OverrideStale();
          yield* db
            .update(operatorChanges)
            .set({ appliedAt: DateTime.toDateUtc(yield* calendar.now) })
            .where(eq(operatorChanges.id, message.changeId));
          yield* record.append({
            event: { _tag: "KindOverridden", kind: override.kind, earned: true, by: proposer, reason: row.why },
          });
          yield* record.append({
            event: {
              _tag: "OperatorChangeApplied",
              changeId: message.changeId,
              setting: overrideSetting,
              value: row.value as Schema.Json,
            },
          });
        }),
      );
    }),
  );

/**
 * Takes one `Confirm` from `principal`: an `override` row is confirmed here; any other row, or none, goes to
 * `acceptConfirm`, so its answers stay story 60's. Answers no id.
 */
export const acceptConfirmOrOverride = (message: Confirm, context: HandlerContext) =>
  Effect.gen(function* () {
    const setting = yield* seal(
      Effect.gen(function* () {
        const db = yield* Db;
        const rows = yield* db
          .select({ setting: operatorChanges.setting })
          .from(operatorChanges)
          .where(eq(operatorChanges.id, message.changeId));
        return rows[0]?.setting;
      }),
    );
    if (setting !== overrideSetting) return yield* acceptConfirm(message, context);
    yield* confirmOverride(message, context.principal.userId);
    const accepted: Accepted = {};
    return accepted;
  });
