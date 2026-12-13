/**
 * The `session` export (story 24, REQ-274, REQ-478, AD-15, AD-17): who is signed in, their role, the database's mode
 * and anchor date, and the working day. The principal comes from the session (INV-17); the name is read from
 * `auth.users` by the principal's id, since the domain `Principal` carries none and the kernel does not import
 * `packages/auth`. The mode and the anchor date come from the database through the Calendar, never from the
 * environment; the working day from the Calendar (INV-15). A user id with no row, or a failed read, is
 * `RecordUnavailable`.
 */
import { Db } from "@kernel/db/Db";
import { authUsers } from "@kernel/db/schema/auth";
import type { Principal } from "@kernel/domain/api/session";
import type { SessionExport } from "@kernel/domain/messages/out/exports/session";
import { eq } from "drizzle-orm";
import { Effect, Option } from "effect";
import { Calendar } from "../calendar/Calendar.js";
import { RecordUnavailable, unavailable } from "../record/errors.js";
import { Settings } from "../settings/Settings.js";

/**
 * The `session` export for a principal. Requires `Db` and the Calendar. The roles that may ask a question (employee,
 * operator) also get the daily question limit in force (story 70, AD-21), read from Settings when the composition
 * holds them (the server's does, `apps/server/src/compose.ts`); finance never gets it. Settings are read optionally so
 * the Outbox's requirements, and every composition that builds it without Settings, stay as they are; without them
 * the field is absent and the screens keep a sentence that names no number.
 */
export const sessionExport = (principal: Principal) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const calendar = yield* Calendar;
    const rows = yield* unavailable(
      db.select({ name: authUsers.name }).from(authUsers).where(eq(authUsers.id, principal.userId)).limit(1),
    );
    const name = rows[0]?.name;
    if (name === undefined || name === "") return yield* new RecordUnavailable();
    const { mode, anchorDate } = yield* calendar.databaseMode;
    const workingDay = yield* calendar.workingDay;
    const asks = principal.role === "employee" || principal.role === "operator";
    const settings = asks ? yield* Effect.serviceOption(Settings) : Option.none();
    const questionsPerDay = Option.isSome(settings) ? (yield* settings.value.values).questionsPerDay : undefined;
    const value: SessionExport = {
      _tag: "session",
      userId: principal.userId,
      name,
      role: principal.role,
      mode,
      anchorDate,
      workingDay,
      ...(questionsPerDay === undefined ? {} : { questionsPerDay }),
    };
    return value;
  });
