/**
 * A working day as people read it (REQ-479, AD-15): the number with its date, from the session's anchor date through
 * the domain's `dateOfWorkingDay`. Fixed English names, the same in every browser.
 */
import { describe, expect, it } from "vitest";
import { formatCalendarDate, workingDayText } from "../src/ui/workingDay.js";

describe("formatCalendarDate", () => {
  it("writes a calendar date as weekday, day, month and year", () => {
    expect(formatCalendarDate("2026-12-03")).toBe("Thu 3 Dec 2026");
    expect(formatCalendarDate("2026-12-14")).toBe("Mon 14 Dec 2026");
    expect(formatCalendarDate("2027-01-01")).toBe("Fri 1 Jan 2027");
    expect(formatCalendarDate("2024-02-29")).toBe("Thu 29 Feb 2024");
  });
});

describe("workingDayText (REQ-479)", () => {
  it("the drill's world: anchor Thu 26 Nov 2026, working day 6 is Thu 3 Dec 2026", () => {
    expect(workingDayText("2026-11-26", 6)).toBe("working day 6, Thu 3 Dec 2026");
  });

  it("day 1 is the anchor date, and weekends are skipped", () => {
    expect(workingDayText("2026-11-26", 1)).toBe("working day 1, Thu 26 Nov 2026");
    expect(workingDayText("2026-11-26", 2)).toBe("working day 2, Fri 27 Nov 2026");
    expect(workingDayText("2026-11-26", 3)).toBe("working day 3, Mon 30 Nov 2026");
  });

  it("a live database's day is a Monday-to-Friday date and says nothing of a simulation", () => {
    const text = workingDayText("2026-12-01", 10);
    expect(text).toBe("working day 10, Mon 14 Dec 2026");
    expect(text).not.toMatch(/simulated/);
  });
});
