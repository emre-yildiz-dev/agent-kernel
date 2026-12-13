/**
 * The kernel's bootstrap (story 73; REQ-125, REQ-126, REQ-267, REQ-268, REQ-269, REQ-127, REQ-303, REQ-270, REQ-434,
 * REQ-435, REQ-474, REQ-483; AD-13, AD-15, AD-23 rule 5). One transaction under an advisory lock fixes a database's
 * mode and anchor date and appends its first settings as operator changes by `bootstrap`:
 *
 * mode, anchorDate, every `SettingValues` key at its PoC default, teacherModel, scoringModel, analystModel (equal to
 * the teacher's), the pack's fixture policy, the price list; then memory version 1 (empty), bundle version 1 pinning
 * it, one `user` change per seed user, and last the caller's insert of the users.
 *
 * A database whose mode is already applied is left as it is: the same mode is `Unchanged`, the other is
 * `ModeMismatch`. The lock makes a concurrent second bootstrap wait and then see the first one's mode. Any failure
 * rolls the whole bootstrap back, the caller's users included. The kernel never imports a pack's package: the pack is
 * the `Pack` service, and the users are the caller's effect (`apps/cli` seeds them through `packages/auth`).
 */

import type { DbShape } from "@kernel/db/Db";
import { Db } from "@kernel/db/Db";
import { bundleDraftOf } from "@kernel/domain/messages/in/operatorChange";
import type { Mode } from "@kernel/domain/messages/out/exports/session";
import { Mode as ModeSchema } from "@kernel/domain/messages/out/exports/session";
import type { ModelReference, Role } from "@kernel/domain/vocabulary";
import { WorkingDay } from "@kernel/domain/vocabulary";
import { sql } from "drizzle-orm";
import { Cause, Effect, Schema } from "effect";
import { isSqlError } from "effect/sql/SqlError";
import { Calendar } from "../calendar/Calendar.js";
import type { Price } from "../gateway/priceList.js";
import { insertMemoryVersion } from "../memory/versions.js";
import { Pack } from "../pack.js";
import { EventRefused, RecordUnavailable } from "../record/errors.js";
import { projections } from "../record/projections.js";
import { makeRecord, Record } from "../record/Record.js";
import { appendBootstrapChange, insertBundleVersion } from "./bundleVersions.js";
import { ModeMismatch, SettingsUnavailable } from "./errors.js";
import { type ApplyError, makeOperatorChanges, type ProposeError } from "./OperatorChanges.js";
import { latestApplied } from "./Settings.js";
import { defaultSettingValues, SettingValues } from "./SettingValues.js";
import { type SettingName, settingCodecOf, type ValueName } from "./settingNames.js";

/** The advisory lock every bootstrap of a database takes for its transaction. A fixed bigint constant. */
export const BOOTSTRAP_LOCK = 7_300_073;

/** A seed user as the change log records it: a name and a role, never a password. */
export interface SeedUser {
  readonly name: string;
  readonly role: Role;
}

export interface BootstrapInput {
  readonly mode: Mode;
  /** The YYYY-MM-DD date of working day 1. */
  readonly anchorDate: string;
  readonly student: ModelReference;
  readonly teacher: ModelReference;
  readonly scoring: ModelReference;
  /** Integer micro-USD per 1,000,000 tokens, one per model reference. */
  readonly prices: ReadonlyArray<Price>;
  readonly users: ReadonlyArray<SeedUser>;
}

export type BootstrapOutcome =
  /** `settings` counts the named settings written, the bundle included and the users excluded. */
  | { readonly _tag: "Seeded"; readonly mode: Mode; readonly settings: number; readonly users: number }
  | { readonly _tag: "Unchanged"; readonly mode: Mode };

export type BootstrapError = ModeMismatch | ProposeError | ApplyError;

const BOOTSTRAP = "bootstrap";

/**
 * The bootstrap's narrowing point for its own database work: Record's tags pass, an interruption stays one, and every
 * other failure or defect becomes `SettingsUnavailable` with its cause dropped (a Drizzle error holds parameters).
 */
const narrow = <A, E, R>(
  self: Effect.Effect<A, E, R>,
): Effect.Effect<A, EventRefused | RecordUnavailable | SettingsUnavailable, R> =>
  Effect.catchCause(self, (cause): Effect.Effect<never, EventRefused | RecordUnavailable | SettingsUnavailable> => {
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

/** The mode already applied to the database, or undefined. Read on the caller's transaction connection. */
const appliedMode = (db: DbShape) =>
  narrow(
    Effect.gen(function* () {
      const row = yield* latestApplied(db, "mode");
      if (row === undefined) return undefined;
      return yield* Schema.decodeUnknownEffect(ModeSchema)(row.value);
    }),
  );

/**
 * Bootstraps the database behind `Db` with the pack behind `Pack`. `seedUsers` inserts the users and returns how many
 * it inserted; it runs last, inside the same transaction, so it must use the same `Db`. It must insert every user of
 * `input.users` or fail: a `user` change is already logged for each. Its failure passes through and rolls everything
 * back.
 */
export const bootstrapDatabase = <E, R>(
  input: BootstrapInput,
  seedUsers: Effect.Effect<number, E, R>,
): Effect.Effect<BootstrapOutcome, BootstrapError | E, Db | Pack | R> =>
  Effect.gen(function* () {
    const db = yield* Db;
    const pack = yield* Pack;

    // Over a fixed Calendar: the live one has no mode or anchor to read before this transaction (INV-15: day 1 in
    // live mode, day 0, the seed's day, in simulation). The store and Record are built here, not taken from layers,
    // so a caller holding them over the live Calendar cannot change the day they stamp.
    const workingDay = WorkingDay.make(input.mode === "live" ? 1 : 0);
    const calendar = Calendar.fixed(workingDay, { mode: input.mode, anchorDate: input.anchorDate });
    const record = yield* makeRecord(projections).pipe(Effect.provide(calendar));
    const store = yield* makeOperatorChanges.pipe(Effect.provideService(Record, record), Effect.provide(calendar));
    const asBootstrap = <A, E2, R2>(effect: Effect.Effect<A, E2, R2>) =>
      effect.pipe(Effect.provideService(Record, record), Effect.provide(calendar));

    const encode = (name: SettingName, value: unknown) =>
      narrow(Schema.encodeUnknownEffect(settingCodecOf(pack, name))(value));

    let settings = 0;
    /** Proposes and applies one setting as `bootstrap` (INV-13, INV-17). */
    const set = (setting: SettingName, value: unknown) =>
      Effect.gen(function* () {
        const json = yield* encode(setting, value);
        const { changeId } = yield* store.propose({ setting, value: json, who: BOOTSTRAP, why: BOOTSTRAP });
        yield* store.apply(changeId);
        settings += 1;
      });

    const body = Effect.gen(function* () {
      yield* narrow(db.execute(sql`select pg_advisory_xact_lock(${sql.raw(String(BOOTSTRAP_LOCK))})`));
      const existing = yield* appliedMode(db);
      if (existing !== undefined) {
        if (existing !== input.mode) return yield* new ModeMismatch();
        return { _tag: "Unchanged", mode: existing } satisfies BootstrapOutcome;
      }

      yield* set("mode", input.mode);
      yield* set("anchorDate", input.anchorDate);
      for (const name of Object.keys(SettingValues.fields) as Array<ValueName>) {
        yield* set(name, defaultSettingValues[name]);
      }
      yield* set("teacherModel", input.teacher);
      yield* set("scoringModel", input.scoring);
      // The analyst starts on the teacher's model, as its own setting (REQ-303).
      yield* set("analystModel", input.teacher);
      yield* set("policy", pack.defaults.policy);
      yield* set("priceList", input.prices);

      // Memory version 1, empty, pinned by bundle version 1 (REQ-268, INV-12).
      const memoryVersionId = yield* narrow(insertMemoryVersion(db, { number: 1, workingDay }));
      // A documented narrowing: a pack's Schemas need no services.
      const bundleCodec = Schema.toCodecJson(bundleDraftOf(pack)) as unknown as Schema.ConstraintCodec<
        unknown,
        Schema.Json
      >;
      const content = yield* narrow(
        Schema.encodeUnknownEffect(bundleCodec)({
          model: input.student,
          memoryVersionId,
          instructions: pack.defaults.instructions,
          examples: [],
          values: pack.defaults.bundleValues,
        }),
      );
      yield* narrow(asBootstrap(insertBundleVersion({ number: 1, memoryVersionId, content })));
      settings += 1;

      for (const user of input.users) {
        yield* narrow(asBootstrap(appendBootstrapChange("user", { name: user.name, role: user.role })));
      }
      const users = yield* seedUsers;
      return { _tag: "Seeded", mode: input.mode, settings, users } satisfies BootstrapOutcome;
    });

    // BEGIN and COMMIT fail as `SqlError`; the body's own failures pass as they are.
    return yield* db
      .transaction(() => body)
      .pipe(Effect.catchIf(isSqlError, () => Effect.fail(new SettingsUnavailable())));
  });
