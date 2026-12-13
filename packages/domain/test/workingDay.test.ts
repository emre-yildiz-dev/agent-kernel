/**
 * The working day as a calendar (architecture 1.5.12; REQ-475, REQ-476, REQ-477): Monday to Friday in
 * Europe/Istanbul time, counted from an anchor date.
 */
import { describe, expect, it } from "@effect/vitest";
import { dateOfWorkingDay, isCalendarDate, istanbulDate, workingDayOf } from "@kernel/domain/workingDay";

/** Noon in Istanbul (09:00 UTC) on a date. */
const noon = (date: string) => new Date(`${date}T09:00:00Z`);

describe("workingDayOf", () => {
  it("REQ-475: numbers Monday to Friday from 1 at a Wednesday anchor", () => {
    expect(workingDayOf("2026-12-16", noon("2026-12-16"))).toBe(1);
    expect(workingDayOf("2026-12-16", noon("2026-12-18"))).toBe(3);
    expect(workingDayOf("2026-12-16", noon("2026-12-21"))).toBe(4);
  });

  it("REQ-475: an anchor on a Saturday makes the next Monday day 1", () => {
    expect(workingDayOf("2026-12-19", noon("2026-12-21"))).toBe(1);
    expect(workingDayOf("2026-12-19", noon("2026-12-20"))).toBe(1);
  });

  it("REQ-476: a Saturday, a Sunday and Friday 21:00 UTC (Saturday in Istanbul) get the next Monday's number", () => {
    expect(workingDayOf("2026-12-16", noon("2026-12-19"))).toBe(4);
    expect(workingDayOf("2026-12-16", noon("2026-12-20"))).toBe(4);
    expect(istanbulDate(new Date("2026-12-18T21:00:00Z"))).toBe("2026-12-19");
    expect(workingDayOf("2026-12-16", new Date("2026-12-18T21:00:00Z"))).toBe(4);
    expect(workingDayOf("2026-12-16", new Date("2026-12-18T20:59:59Z"))).toBe(3);
  });

  it("gives 0 and negative days before the anchor", () => {
    expect(workingDayOf("2026-11-26", noon("2026-11-25"))).toBe(0);
    expect(workingDayOf("2026-11-26", noon("2026-11-24"))).toBe(-1);
  });
});

describe("dateOfWorkingDay", () => {
  it("REQ-477: gives the Istanbul date of a working day", () => {
    expect(dateOfWorkingDay("2026-12-16", 1)).toBe("2026-12-16");
    expect(dateOfWorkingDay("2026-12-16", 3)).toBe("2026-12-18");
    expect(dateOfWorkingDay("2026-12-16", 4)).toBe("2026-12-21");
  });

  it("REQ-477: the drill's world: anchor 2026-11-26 gives day 6 on 2026-12-03 and day 0 on 2026-11-25", () => {
    expect(dateOfWorkingDay("2026-11-26", 6)).toBe("2026-12-03");
    expect(dateOfWorkingDay("2026-11-26", 0)).toBe("2026-11-25");
    expect(dateOfWorkingDay("2026-11-26", -1)).toBe("2026-11-24");
    expect(dateOfWorkingDay("2026-12-21", 0)).toBe("2026-12-18"); // a Monday anchor: day 0 is the Friday before
    expect(dateOfWorkingDay("2026-12-19", 0)).toBe("2026-12-18"); // a Saturday anchor: day 1 is Monday 21
    expect(dateOfWorkingDay("2026-12-19", 1)).toBe("2026-12-21");
  });

  it("round-trips with workingDayOf, day 0 and negative days included, across weekends and a year end", () => {
    // Thursday, Wednesday, Monday, Saturday, Sunday and a year-end Friday anchor.
    for (const anchor of ["2026-11-26", "2026-12-16", "2026-12-21", "2026-12-19", "2026-12-20", "2027-01-01"]) {
      for (let day = -30; day <= 400; day++) {
        const date = dateOfWorkingDay(anchor, day);
        const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
        expect(weekday >= 1 && weekday <= 5).toBe(true);
        expect(workingDayOf(anchor, noon(date))).toBe(day);
      }
    }
  });
});

describe("isCalendarDate", () => {
  it("accepts a real YYYY-MM-DD date and refuses anything else", () => {
    expect(isCalendarDate("2026-11-26")).toBe(true);
    expect(isCalendarDate("2028-02-29")).toBe(true);
    for (const bad of ["2026-02-30", "2026-13-01", "2026-1-1", "26-11-26", "2026-11-26T00:00:00Z", ""]) {
      expect(isCalendarDate(bad)).toBe(false);
    }
  });
});
