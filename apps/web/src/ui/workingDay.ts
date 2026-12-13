/**
 * A working day as people read it (story 66, REQ-479, AD-15, AD-20): its number with its date, `working day 6, Thu 3
 * Dec 2026`. The one shared piece: every screen that shows a working day calls `workingDayText`.
 *
 * The date is the domain's: `dateOfWorkingDay` of `@kernel/domain/workingDay` turns the session's anchor date and the
 * number into a calendar date (architecture 1.5.12). This file only writes that date in words. The names are fixed
 * English ones, not `Intl`'s, so the text is the same in every browser and on the server. A calendar date has no time
 * of day and is never labelled UTC.
 */
import { dateOfWorkingDay } from "@kernel/domain/workingDay";

const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/** `2026-12-03` as `Thu 3 Dec 2026`. The weekday is the calendar's, read from the date alone. */
export const formatCalendarDate = (date: string): string => {
  const [year = 0, month = 1, day = 1] = date.split("-").map(Number);
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return `${weekdays[weekday] ?? ""} ${day} ${months[month - 1] ?? ""} ${year}`;
};

/** `working day 6, Thu 3 Dec 2026`, for working day 1 on `anchorDate` (YYYY-MM-DD). */
export const workingDayText = (anchorDate: string, day: number): string =>
  `working day ${day}, ${formatCalendarDate(dateOfWorkingDay(anchorDate, day))}`;
