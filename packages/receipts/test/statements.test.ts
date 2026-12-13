/**
 * The field check's statements (story 103, REQ-599, REQ-600, REQ-601, AD-23 rule 10): fields in, statements out. Each
 * statement names the normalised value without ambiguity and the forms a receipt prints it in, built by rule from the
 * value with fixed tables only.
 */
import { describe, expect, it } from "@effect/vitest";
import type { ReceiptFields } from "../src/fields.js";
import { amountStatement, dateStatement, rules } from "../src/rules.js";

const fields = (date: string, minorUnits: number, currency: string): ReceiptFields => ({
  receiptNumber: "0042",
  merchant: { name: "Lokanta", taxNumber: "1234567890", merchantClass: "restaurant" },
  date,
  amount: { minorUnits, currency },
});

/** The statements `scoredValues` writes for the fields, by field name. */
const statementsOf = (f: ReceiptFields) =>
  Object.fromEntries(rules.scoredValues(f).map((value) => [value.field, value.statement]));

describe("the date's statement (REQ-599, REQ-600)", () => {
  it("names the month by name and both printed orders, with the ruling's sentence", () => {
    const { date } = statementsOf(fields("2026-12-09", 247_413, "TRY"));
    expect(date).toBe(
      "The date printed on this receipt is 9 December 2026 (2026-12-09). Receipts print dates in the order usual in " +
        "their country: day first in Türkiye and most of Europe (09.12.2026), month first in the United States " +
        "(12/09/2026).",
    );
  });

  it("writes both orders from the digits when the day is over 12 and when day and month are equal", () => {
    const late = dateStatement("2026-03-25");
    expect(late).toContain("25 March 2026 (2026-03-25)");
    expect(late).toContain("(25.03.2026)");
    expect(late).toContain("(03/25/2026)");
    const same = dateStatement("2026-05-05");
    expect(same).toContain("5 May 2026 (2026-05-05)");
    expect(same).toContain("(05.05.2026)");
    expect(same).toContain("(05/05/2026)");
  });

  it("names every month by its English name", () => {
    expect(dateStatement("2026-01-31")).toContain("31 January 2026");
    expect(dateStatement("2026-09-12")).toContain("12 September 2026");
    const names = [
      "January",
      "February",
      "March",
      "April",
      "May",
      "June",
      "July",
      "August",
      "September",
      "October",
      "November",
      "December",
    ];
    names.forEach((name, i) => {
      expect(dateStatement(`2026-${String(i + 1).padStart(2, "0")}-15`)).toContain(`15 ${name} 2026`);
    });
  });
});

describe("the amount's statement (REQ-599, REQ-600, REQ-601)", () => {
  it("names the total to pay with its code and name, its parts and both decimal marks", () => {
    const { amount } = statementsOf(fields("2026-12-09", 247_413, "TRY"));
    expect(amount).toBe(
      "The total to pay printed on this receipt is 2474.13 TRY (Turkish Lira): 2474 whole units and 13 hundredths. " +
        "It may be printed with a decimal comma or a decimal point (2.474,13 or 2,474.13), with a currency sign, " +
        "name or code, or none. A receipt that prints no currency counts as the currency of the country it was " +
        "issued in. A receipt that prints another currency does not confirm this amount.",
    );
    expect(amount).toContain("total to pay");
    expect(amount).toContain("2474.13 TRY");
    expect(amount).toContain("Turkish Lira");
  });

  it("carries both currency sentences for any amount (REQ-601)", () => {
    for (const amount of [
      { minorUnits: 247_413, currency: "TRY" },
      { minorUnits: 5, currency: "EUR" },
      { minorUnits: 1850, currency: "JPY" },
      { minorUnits: 1_850_125, currency: "IQD" },
      { minorUnits: 185_000, currency: "XYZ" },
    ]) {
      const statement = amountStatement(amount);
      expect(statement).toContain("prints no currency counts as the currency of the country it was issued in");
      expect(statement).toContain("prints another currency does not confirm");
    }
  });

  it("gives a currency without decimals no decimal mark, and its grouped forms", () => {
    const statement = amountStatement({ minorUnits: 1850, currency: "JPY" });
    expect(statement).toContain("1850 JPY (Japanese Yen): 1850 whole units, with no decimals.");
    expect(statement).toContain("(1,850 or 1.850)");
    expect(statement).not.toContain("decimal comma");
    expect(statement).not.toContain("decimal point");
    expect(amountStatement({ minorUnits: 500, currency: "JPY" })).toContain(
      "It may be printed as 500, with a currency",
    );
  });

  it("gives a currency of three decimals its thousandths", () => {
    const statement = amountStatement({ minorUnits: 1_850_125, currency: "IQD" });
    expect(statement).toContain("1850.125 IQD (Iraqi Dinar): 1850 whole units and 125 thousandths.");
    expect(statement).toContain("(1.850,125 or 1,850.125)");
  });

  it("names an unknown code by its code alone", () => {
    const statement = amountStatement({ minorUnits: 185_000, currency: "XYZ" });
    expect(statement).toContain("is 1850.00 XYZ: 1850 whole units and 0 hundredths.");
    expect(statement).not.toContain("XYZ (");
  });

  it("groups every thousand, and leaves an amount under a thousand ungrouped", () => {
    expect(amountStatement({ minorUnits: 24_741_300, currency: "TRY" })).toContain("(247.413,00 or 247,413.00)");
    expect(amountStatement({ minorUnits: 123_456_789, currency: "EUR" })).toContain("(1.234.567,89 or 1,234,567.89)");
    const small = amountStatement({ minorUnits: 5, currency: "TRY" });
    expect(small).toContain("0.05 TRY (Turkish Lira): 0 whole units and 5 hundredths.");
    expect(small).toContain("(0,05 or 0.05)");
  });

  it("is a pure function of the value: the same amount always gives the same words", () => {
    const amount = { minorUnits: 247_413, currency: "TRY" };
    expect(amountStatement(amount)).toBe(amountStatement({ ...amount }));
    expect(rules.scoredValues(fields("2026-12-09", 247_413, "TRY"))).toEqual(
      rules.scoredValues(fields("2026-12-09", 247_413, "TRY")),
    );
  });
});
