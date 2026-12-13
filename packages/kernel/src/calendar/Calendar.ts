/**
 * The Calendar (story 12, REQ-080, AD-15): the working day every event carries, and the real UTC time. The fixed
 * layer serves one day; the live layer (story 23, REQ-129, REQ-475) reads the mode and the working day from settings.
 * Both serve the database's mode and anchor date to readers outside the settings store (story 73, REQ-484).
 */
import { Db } from "@kernel/db/Db";
import { operatorChanges } from "@kernel/db/schema/settings";
import { Mode } from "@kernel/domain/messages/out/exports/session";
import { WorkingDay } from "@kernel/domain/vocabulary";
import { workingDayOf } from "@kernel/domain/workingDay";
import { and, asc, desc, eq, isNotNull } from "drizzle-orm";
import { Cause, Context, DateTime, Effect, Layer, Option, Ref, Schema } from "effect";
import { SettingsUnavailable } from "../settings/errors.js";

/** A database's mode and its anchor date, the YYYY-MM-DD date of working day 1, both fixed for its life (AD-15). */
export interface DatabaseMode {
  readonly mode: Mode;
  readonly anchorDate: string;
}

/** The database's mode and, in live mode, its anchor date: what the working day needs. */
type ModeRow = { readonly mode: "live"; readonly anchorDate: string } | { readonly mode: "simulation" };

export class Calendar extends Context.Service<
  Calendar,
  {
    /** The working day, an integer for every rule. */
    readonly workingDay: Effect.Effect<WorkingDay>;
    /** Real time in UTC, from the clock: the working day never replaces it. */
    readonly now: Effect.Effect<DateTime.Utc>;
    /**
     * The database's mode and anchor date (story 73, REQ-484), for readers outside the settings store: the session
     * export, the worker's composition, the day advance. Dies `SettingsUnavailable` until both are applied.
     */
    readonly databaseMode: Effect.Effect<DatabaseMode>;
  }
>()("@kernel/kernel/calendar/Calendar") {
  /**
   * A Calendar fixed on one working day, with the real clock. It serves the database mode it is handed; without one,
   * `databaseMode` dies `SettingsUnavailable`, as the live layer does before the bootstrap.
   */
  static readonly fixed = (day: WorkingDay, databaseMode?: DatabaseMode): Layer.Layer<Calendar> =>
    Layer.succeed(
      Calendar,
      Calendar.of({
        workingDay: Effect.succeed(day),
        now: DateTime.now,
        databaseMode: databaseMode === undefined ? Effect.die(new SettingsUnavailable()) : Effect.succeed(databaseMode),
      }),
    );

  /**
   * The Calendar of a database's mode (REQ-129, REQ-475). Live: Monday to Friday in Istanbul time, counted from the
   * applied `anchorDate` (`workingDayOf(anchorDate, now)`). Simulation: the latest applied `workingDay` change, or 0
   * when there is none.
   *
   * It reads `settings.operator_changes` directly: through the Settings service it would make a cycle. The mode and
   * the anchor are read once, at the first read that finds them, and cached: both are fixed for life. A database with
   * no applied mode, a live one with no applied anchor, or a failed read is a defect tagged `SettingsUnavailable`; the
   * cause is dropped. Requires `Db`.
   *
   * So the first `mode` and `anchorDate` changes (the bootstrap, story 73) are written over `Calendar.fixed`: day 1 in
   * live mode, day 0 in simulation.
   */
  static readonly layer: Layer.Layer<Calendar, never, Db> = Layer.effect(
    Calendar,
    Effect.gen(function* () {
      const db = yield* Db;
      const cached = yield* Ref.make(Option.none<ModeRow>());

      /** The first applied value of a setting fixed for life, or undefined. */
      const fixedValue = (setting: "mode" | "anchorDate") =>
        Effect.map(
          db
            .select({ value: operatorChanges.value })
            .from(operatorChanges)
            .where(and(eq(operatorChanges.setting, setting), isNotNull(operatorChanges.appliedAt)))
            .orderBy(asc(operatorChanges.appliedAt), asc(operatorChanges.id))
            .limit(1),
          (rows) => rows[0],
        );

      const modeRow = Effect.gen(function* () {
        const known = yield* Ref.get(cached);
        if (Option.isSome(known)) return known.value;
        const modeChange = yield* fixedValue("mode");
        if (modeChange === undefined) return yield* Effect.die(new SettingsUnavailable());
        const mode = yield* Schema.decodeUnknownEffect(Mode)(modeChange.value);
        let found: ModeRow = { mode: "simulation" };
        if (mode === "live") {
          const anchorChange = yield* fixedValue("anchorDate");
          if (anchorChange === undefined) return yield* Effect.die(new SettingsUnavailable());
          found = { mode, anchorDate: yield* Schema.decodeUnknownEffect(Schema.String)(anchorChange.value) };
        }
        yield* Ref.set(cached, Option.some(found));
        return found;
      });

      const simulatedDay = Effect.gen(function* () {
        const rows = yield* db
          .select({ value: operatorChanges.value })
          .from(operatorChanges)
          .where(and(eq(operatorChanges.setting, "workingDay"), isNotNull(operatorChanges.appliedAt)))
          .orderBy(desc(operatorChanges.appliedAt), desc(operatorChanges.id))
          .limit(1);
        const row = rows[0];
        return row === undefined ? WorkingDay.make(0) : yield* Schema.decodeUnknownEffect(WorkingDay)(row.value);
      });

      const workingDay = Effect.gen(function* () {
        const row = yield* modeRow;
        if (row.mode === "simulation") return yield* simulatedDay;
        const now = yield* DateTime.now;
        return yield* Schema.decodeUnknownEffect(WorkingDay)(workingDayOf(row.anchorDate, DateTime.toDateUtc(now)));
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.die(new SettingsUnavailable()),
        ),
      );

      // Its own cache: `modeRow` holds no anchor in simulation, and the working day must not start needing one there.
      const knownDatabaseMode = yield* Ref.make(Option.none<DatabaseMode>());
      const databaseMode = Effect.gen(function* () {
        const known = yield* Ref.get(knownDatabaseMode);
        if (Option.isSome(known)) return known.value;
        const modeChange = yield* fixedValue("mode");
        const anchorChange = yield* fixedValue("anchorDate");
        if (modeChange === undefined || anchorChange === undefined) return yield* Effect.die(new SettingsUnavailable());
        const found: DatabaseMode = {
          mode: yield* Schema.decodeUnknownEffect(Mode)(modeChange.value),
          anchorDate: yield* Schema.decodeUnknownEffect(Schema.String)(anchorChange.value),
        };
        yield* Ref.set(knownDatabaseMode, Option.some(found));
        return found;
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.die(new SettingsUnavailable()),
        ),
      );

      return Calendar.of({ workingDay, now: DateTime.now, databaseMode });
    }),
  );
}
