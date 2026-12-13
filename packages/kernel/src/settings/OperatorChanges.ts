/**
 * The operator-change store (story 23, REQ-128, REQ-272, AD-13): the only writer of `settings.operator_changes`.
 * Current settings are the fold of the applied changes (`Settings.layer`). Each write is one transaction that holds
 * the row change and Record's append of its event: Record's own transaction becomes a savepoint inside it, so a failed
 * append rolls the row back too.
 *
 * The message path is the Inbox's (stories 74 and 60). A change that loosens a check stays proposed until a second
 * person's `confirm` (story 60) stores its `settings.confirmations` row and applies it in one transaction; PostgreSQL
 * refuses a confirmation by the proposer. Apply judges the change again against the value it
 * replaces, so a change that tightened when proposed and loosens by the time it is applied needs one too.
 *
 * Applying a `priceList` change also stores a new `settings.price_lists` version in the same transaction (story 73).
 *
 * The first `mode` and `anchorDate` changes (the bootstrap, story 73) are written over `Calendar.fixed`: day 1 in live
 * mode, day 0 in simulation. The live Calendar has no mode or anchor to read before them.
 */
import { Db } from "@kernel/db/Db";
import { confirmations, operatorChanges, priceLists } from "@kernel/db/schema/settings";
import { OperatorChangeId, type UserId } from "@kernel/domain/ids";
import type { Actor } from "@kernel/domain/vocabulary";
import { eq } from "drizzle-orm";
import { Cause, Context, DateTime, Effect, Layer, Schema } from "effect";
import { Calendar } from "../calendar/Calendar.js";
import { Pack } from "../pack.js";
import { EventRefused, RecordUnavailable } from "../record/errors.js";
import { Record } from "../record/Record.js";
import { loosens } from "../rules/loosens.js";
import {
  ChangeAlreadyApplied,
  ChangeNotFound,
  ConfirmationMissing,
  ConfirmerIsProposer,
  SettingIsFixed,
  SettingsUnavailable,
  UnknownSetting,
  ValueRefused,
} from "./errors.js";
import { currentValueJson, latestApplied } from "./Settings.js";
import {
  declarationOf,
  fixedSettingNames,
  isSettingName,
  isValueName,
  seedOnlySettingNames,
  settingCodecOf,
} from "./settingNames.js";

/** A proposed change. `who` is the principal, never a payload field (AD-17). */
export interface ProposeInput {
  readonly setting: string;
  readonly value: unknown;
  readonly who: Actor;
  readonly why: string;
}

/** The stored change's id, and whether it loosens a check and so waits for a second person. */
export interface Proposed {
  readonly changeId: OperatorChangeId;
  readonly loosens: boolean;
}

/** A second person's confirmation. `who` is the principal, never a payload field (AD-17); always a user. */
export interface ConfirmInput {
  readonly changeId: OperatorChangeId;
  readonly who: UserId;
  readonly why: string;
}

export type ProposeError =
  | UnknownSetting
  | ValueRefused
  | SettingIsFixed
  | EventRefused
  | RecordUnavailable
  | SettingsUnavailable;

export type ApplyError =
  | UnknownSetting
  | ChangeNotFound
  | ChangeAlreadyApplied
  | ConfirmationMissing
  | SettingIsFixed
  | EventRefused
  | RecordUnavailable
  | SettingsUnavailable;

export interface OperatorChangesShape {
  /**
   * Decodes the value with the setting's Schema, then stores the change with who, why and whether it loosens, and
   * appends `OperatorChangeProposed`, in one transaction.
   */
  propose(input: ProposeInput): Effect.Effect<Proposed, ProposeError>;
  /** Sets `applied_at` from the Calendar and appends `OperatorChangeApplied`, in one transaction. */
  apply(changeId: OperatorChangeId): Effect.Effect<void, ApplyError>;
  /**
   * Proposes the change and, when it loosens no check, applies it, in one transaction (story 60): a failed apply rolls
   * the proposal back, so a resend is taken. A change that loosens a check is stored as proposed and committed; the
   * caller answers it.
   */
  proposeAndApply(input: ProposeInput): Effect.Effect<Proposed, ProposeError | ApplyError>;
  /**
   * A second person confirms a change (story 60, REQ-228): stores the confirmation row, appends
   * `OperatorChangeConfirmed` and applies the change, in one transaction. A failed apply rolls the confirmation back,
   * so the change stays proposed and unconfirmed.
   */
  confirm(input: ConfirmInput): Effect.Effect<void, ConfirmError>;
}

export type ConfirmError = ApplyError | ConfirmerIsProposer;

type Passed = ProposeError | ApplyError | ConfirmerIsProposer;

const passes = (error: unknown): error is Passed =>
  error instanceof UnknownSetting ||
  error instanceof ValueRefused ||
  error instanceof SettingIsFixed ||
  error instanceof ChangeNotFound ||
  error instanceof ChangeAlreadyApplied ||
  error instanceof ConfirmationMissing ||
  error instanceof ConfirmerIsProposer ||
  error instanceof EventRefused ||
  error instanceof RecordUnavailable ||
  error instanceof SettingsUnavailable;

/**
 * The store's one narrowing point: its own tags and Record's pass through, an interruption stays one, and every other
 * failure or defect becomes `SettingsUnavailable` with its cause dropped (a Drizzle error holds bound parameters).
 */
const seal = <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, Extract<E, Passed> | SettingsUnavailable, R> =>
  Effect.catchCause(self, (cause): Effect.Effect<never, Extract<E, Passed> | SettingsUnavailable> => {
    if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
    for (const reason of cause.reasons) {
      if (Cause.isFailReason(reason) && passes(reason.error)) {
        return Effect.fail(reason.error as Extract<E, Passed>);
      }
    }
    return Effect.fail(new SettingsUnavailable());
  });

const selfConfirmationConstraint = "confirmations_confirmer_is_not_proposer";

/**
 * Whether a failure names the constraint `name` anywhere along its `reason` and `cause` chain. Drizzle wraps the
 * SqlError, which wraps the driver's error; the constraint name sits on one of them. The one detector for every
 * constraint the kernel maps to a tag (here and in `memory/Reviews.ts`).
 */
export const namesConstraint =
  (name: string) =>
  (error: unknown): boolean => {
    const seen = new Set<unknown>();
    let queue: Array<unknown> = [error];
    while (queue.length > 0) {
      const next: Array<unknown> = [];
      for (const value of queue) {
        if (typeof value !== "object" || value === null || seen.has(value)) continue;
        seen.add(value);
        if (Cause.isCause(value)) {
          for (const reason of value.reasons) {
            if (Cause.isFailReason(reason)) next.push(reason.error);
            else if (Cause.isDieReason(reason)) next.push(reason.defect);
          }
          continue;
        }
        const record = value as { readonly constraint?: unknown; readonly reason?: unknown; readonly cause?: unknown };
        if (record.constraint === name) return true;
        next.push(record.reason, record.cause);
      }
      queue = next;
    }
    return false;
  };

/** Whether a failure names the self-confirmation constraint (`confirmations_confirmer_is_not_proposer`). */
export const namesSelfConfirmation = namesConstraint(selfConfirmationConstraint);

/** `seal`, except that PostgreSQL's refusal of a self-confirmation becomes `ConfirmerIsProposer`. */
const sealConfirm = <A, E, R>(
  self: Effect.Effect<A, E, R>,
): Effect.Effect<A, Extract<E, Passed> | ConfirmerIsProposer | SettingsUnavailable, R> =>
  seal(
    Effect.catchCause(
      self,
      (cause): Effect.Effect<never, E | ConfirmerIsProposer> =>
        !Cause.hasInterruptsOnly(cause) && namesSelfConfirmation(cause)
          ? Effect.fail(new ConfirmerIsProposer())
          : Effect.failCause(cause),
    ),
  );

/** The party key of an actor: `user:<uuid>` for a person, `bootstrap` for the bootstrap command. */
const partyOf = (who: Actor): string => (who === "bootstrap" ? "bootstrap" : `user:${who}`);

export const makeOperatorChanges = Effect.gen(function* () {
  const db = yield* Db;
  const record = yield* Record;
  const calendar = yield* Calendar;
  const pack = yield* Pack;

  /** Whether a setting fixed for life already has an applied change. */
  const isFixed = (setting: string) =>
    (fixedSettingNames as ReadonlyArray<string>).includes(setting)
      ? Effect.map(latestApplied(db, setting as "mode" | "anchorDate"), (row) => row !== undefined)
      : Effect.succeed(false);

  /**
   * Whether `proposer` (a party key) may propose this name. The working day's writer is the day-advance story, not this
   * store. A seed-only name (`policy`) passes for the bootstrap alone: its later writer is the `PolicyVersion` message.
   */
  const isProposable = (setting: string, proposer: string) =>
    isSettingName(setting) &&
    setting !== "workingDay" &&
    (proposer === "bootstrap" || !(seedOnlySettingNames as ReadonlyArray<string>).includes(setting));

  const propose = (input: ProposeInput) =>
    seal(
      Effect.gen(function* () {
        const setting = input.setting;
        if (!isProposable(setting, partyOf(input.who)) || !isSettingName(setting)) return yield* new UnknownSetting();
        const declaration = declarationOf(setting);
        if (declaration === undefined) return yield* new UnknownSetting();
        const codec = settingCodecOf(pack, setting);
        const decoded = yield* Effect.mapError(
          Schema.decodeUnknownEffect(codec)(input.value),
          () => new ValueRefused(),
        );
        const value = yield* Effect.mapError(Schema.encodeUnknownEffect(codec)(decoded), () => new ValueRefused());
        if (input.why === "") return yield* new ValueRefused();
        if (yield* isFixed(setting)) return yield* new SettingIsFixed();
        const oldValue = isValueName(setting) ? yield* currentValueJson(db, pack, setting) : undefined;
        const changeLoosens = loosens(declaration, oldValue, value);
        const changeId = OperatorChangeId.make(Bun.randomUUIDv7());

        yield* db.transaction(() =>
          Effect.gen(function* () {
            const workingDay = yield* calendar.workingDay;
            const now = yield* calendar.now;
            yield* db.insert(operatorChanges).values({
              id: changeId,
              setting,
              value,
              proposer: partyOf(input.who),
              why: input.why,
              loosens: changeLoosens,
              workingDay,
              proposedAt: DateTime.toDateUtc(now),
            });
            yield* record.append({
              event: {
                _tag: "OperatorChangeProposed",
                changeId,
                setting,
                value: value as Schema.Json,
                who: input.who,
                why: input.why,
              },
            });
          }),
        );
        return { changeId, loosens: changeLoosens } satisfies Proposed;
      }),
    );

  /**
   * The apply's body, run inside a transaction its caller opens: `apply` alone, or `confirm` together with the
   * confirmation row and its event.
   */
  const applyInTransaction = (changeId: OperatorChangeId) =>
    Effect.gen(function* () {
      // Locks the row, so two applies of one change cannot both pass the check below.
      const rows = yield* db.select().from(operatorChanges).where(eq(operatorChanges.id, changeId)).for("update");
      const row = rows[0];
      if (row === undefined) return yield* new ChangeNotFound();
      if (row.appliedAt !== null) return yield* new ChangeAlreadyApplied();
      const setting = row.setting;
      if (!isProposable(setting, row.proposer) || !isSettingName(setting)) return yield* new UnknownSetting();
      if (yield* isFixed(setting)) return yield* new SettingIsFixed();
      // Judged again against the value it now replaces: a change that tightened when proposed can loosen after
      // another change was applied.
      const declaration = declarationOf(setting);
      const current = isValueName(setting) ? yield* currentValueJson(db, pack, setting) : undefined;
      if (row.loosens || (declaration !== undefined && loosens(declaration, current, row.value))) {
        const confirmed = yield* db
          .select({ changeId: confirmations.changeId })
          .from(confirmations)
          .where(eq(confirmations.changeId, changeId));
        if (confirmed.length === 0) return yield* new ConfirmationMissing();
      }
      const now = yield* calendar.now;
      yield* db
        .update(operatorChanges)
        .set({ appliedAt: DateTime.toDateUtc(now) })
        .where(eq(operatorChanges.id, changeId));
      // A price list is versioned (story 73, REQ-474): each applied change stores a new version in this
      // transaction, which `PriceListsLive` serves as the current one.
      if (setting === "priceList") {
        yield* db
          .insert(priceLists)
          .values({ id: Bun.randomUUIDv7(), changeId, content: row.value, createdAt: DateTime.toDateUtc(now) });
      }
      yield* record.append({
        event: { _tag: "OperatorChangeApplied", changeId, setting: row.setting, value: row.value as Schema.Json },
      });
    });

  const apply = (changeId: OperatorChangeId) => seal(db.transaction(() => applyInTransaction(changeId)));

  const proposeAndApply = (input: ProposeInput) =>
    seal(
      db.transaction(() =>
        Effect.gen(function* () {
          const proposed = yield* propose(input);
          if (proposed.loosens) return proposed;
          // Apply judges the change again against the value it now replaces. When another apply of the setting
          // committed in between and the change now loosens, it fails before any write: the proposal is kept and
          // answered as one that waits for a second person, never rolled back.
          return yield* applyInTransaction(proposed.changeId).pipe(
            Effect.as(proposed),
            Effect.catchTag("ConfirmationMissing", () => Effect.succeed({ ...proposed, loosens: true })),
          );
        }),
      ),
    );

  const confirm = (input: ConfirmInput) =>
    sealConfirm(
      db.transaction(() =>
        Effect.gen(function* () {
          // Locks the row, so a confirm and an apply of one change cannot both pass.
          const rows = yield* db
            .select()
            .from(operatorChanges)
            .where(eq(operatorChanges.id, input.changeId))
            .for("update");
          const row = rows[0];
          if (row === undefined) return yield* new ChangeNotFound();
          if (row.appliedAt !== null) return yield* new ChangeAlreadyApplied();
          // PostgreSQL refuses a confirmer who is the proposer (`confirmations_confirmer_is_not_proposer`, story 19):
          // no check here stands in for it. `proposer` is the row's copy, held equal to it by the foreign key.
          yield* db.insert(confirmations).values({
            changeId: input.changeId,
            proposer: row.proposer,
            confirmer: partyOf(input.who),
            why: input.why,
            confirmedAt: DateTime.toDateUtc(yield* calendar.now),
          });
          yield* record.append({
            event: { _tag: "OperatorChangeConfirmed", changeId: input.changeId, confirmer: input.who, why: input.why },
          });
          yield* applyInTransaction(input.changeId);
        }),
      ),
    );

  return OperatorChanges.of({ propose, apply, proposeAndApply, confirm });
});

export class OperatorChanges extends Context.Service<OperatorChanges, OperatorChangesShape>()(
  "@kernel/kernel/settings/OperatorChanges",
) {
  /** The store. Requires `Db`, `Record`, `Calendar` and `Pack`. */
  static readonly layer = Layer.effect(OperatorChanges, makeOperatorChanges);
}
