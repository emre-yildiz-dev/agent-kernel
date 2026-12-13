/**
 * The working day as a calendar (architecture 1.5.12, AD-15; REQ-475, REQ-476, REQ-477): Monday to Friday in
 * Europe/Istanbul time, counted from an anchor date, the YYYY-MM-DD date of working day 1. An anchor on a weekend makes
 * the next Monday day 1. An instant on a Saturday or Sunday gets the next Monday's number. Day 0 is the working date
 * before day 1, and earlier days are negative. No holidays. `workingDayOf` and `dateOfWorkingDay` are inverse on
 * working dates.
 *
 * Pure and import-free, so the web app can import it by subpath `@kernel/domain/workingDay`.
 *
 * @module
 */

const MS_PER_DAY = 86_400_000;
/** 1970-01-05, the first Monday after the epoch, as a day count since 1970-01-01. */
const FIRST_MONDAY = 4;

const istanbulFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: "Europe/Istanbul",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** The Istanbul calendar date of an instant, as YYYY-MM-DD. */
export const istanbulDate = (instant: Date): string => {
  const parts = istanbulFormat.formatToParts(instant);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
};

/** Whether `date` is a real calendar date written YYYY-MM-DD. */
export const isCalendarDate = (date: string): boolean =>
  /^\d{4}-\d{2}-\d{2}$/.test(date) && dateOfDayCount(dayCountOf(date)) === date;

/** Days since 1970-01-01 of a YYYY-MM-DD calendar date. */
const dayCountOf = (date: string): number => {
  const [year, month, day] = date.split("-").map(Number);
  return Math.round(Date.UTC(year ?? Number.NaN, (month ?? Number.NaN) - 1, day ?? Number.NaN) / MS_PER_DAY);
};

/** The YYYY-MM-DD calendar date of a day count since 1970-01-01. */
const dateOfDayCount = (dayCount: number): string => {
  const date = new Date(dayCount * MS_PER_DAY);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString().slice(0, 10);
};

/** Mondays to Fridays counted from 1970-01-05 (index 0); a Saturday or Sunday counts as the next Monday. */
const weekdayIndexOf = (date: string): number => {
  const sinceMonday = dayCountOf(date) - FIRST_MONDAY;
  const week = Math.floor(sinceMonday / 7);
  const weekday = sinceMonday - 7 * week; // 0 Monday … 6 Sunday
  return weekday >= 5 ? 5 * (week + 1) : 5 * week + weekday;
};

/** The working day of the instant `at`, for working day 1 on `anchorDate` (YYYY-MM-DD). */
export const workingDayOf = (anchorDate: string, at: Date): number =>
  weekdayIndexOf(istanbulDate(at)) - weekdayIndexOf(anchorDate) + 1;

/** The Istanbul date, YYYY-MM-DD, of working day `day` (0 or negative included), for day 1 on `anchorDate`. */
export const dateOfWorkingDay = (anchorDate: string, day: number): string => {
  const index = weekdayIndexOf(anchorDate) + day - 1;
  const week = Math.floor(index / 5);
  return dateOfDayCount(FIRST_MONDAY + 7 * week + (index - 5 * week));
};
