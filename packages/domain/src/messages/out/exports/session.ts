/**
 * The `session` export (story 18, AD-17; story 24, REQ-478): who is signed in, their role, the database's mode, its
 * anchor date (the date of working day 1, AD-15) and the working day; for the roles that may ask a question (employee,
 * operator; story 70, AD-21) the daily question limit in force, a setting, so it carries no trust label.
 */
import { Schema } from "effect";
import { UserId } from "../../../ids.js";
import { Role, WorkingDay } from "../../../vocabulary.js";
import { isCalendarDate } from "../../../workingDay.js";

/** A database is in one mode for its whole life (AD-15). */
export const Mode = Schema.Literals(["live", "simulation"]);
export type Mode = typeof Mode.Type;

/** A real calendar date written YYYY-MM-DD. */
export const CalendarDate = Schema.String.check(
  Schema.makeFilter((date: string) => isCalendarDate(date) || "a YYYY-MM-DD calendar date", {
    expected: "a YYYY-MM-DD calendar date",
  }),
);

/**
 * The daily question limit in force (story 70): a setting, not a metered number, so it carries no trust label (AD-9).
 * A non-negative integer, as the setting is: an operator may set it to 0.
 */
export const QuestionsPerDay = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const SessionExport = Schema.TaggedStruct("session", {
  userId: UserId,
  name: Schema.NonEmptyString,
  role: Role,
  mode: Mode,
  anchorDate: CalendarDate,
  workingDay: WorkingDay,
  /** Questions a person may ask a day. Absent for finance, which has no question. */
  questionsPerDay: Schema.optionalKey(QuestionsPerDay),
});
export type SessionExport = typeof SessionExport.Type;
