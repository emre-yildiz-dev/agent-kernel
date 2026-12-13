/**
 * The answer card's words (story 70, REQ-325, INV-21): the lookup said in words, and no banned word in the question
 * pieces' source.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { PlannedQuery } from "@kernel/domain/query";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { lookedUp } from "../src/question/card.js";

const query = Schema.decodeUnknownSync(PlannedQuery);

describe("lookedUp", () => {
  it("names the employee's own receipts, the filters, the count and the row cap", () => {
    expect(
      lookedUp(
        query({
          _tag: "jobs",
          filters: { level: "teacher", fromDay: 6, toDay: 6 },
          aggregate: { _tag: "Count" },
          rowCap: 500,
        }),
        "employee",
        "2026-11-26",
      ),
    ).toBe(
      "Looked up: your receipts, decided at the teacher level, received on working day 6, Thu 3 Dec 2026, with their count. Up to 500 rows.",
    );
  });

  it("says jobs to the operator, and a day by its number when no anchor is known", () => {
    expect(lookedUp(query({ _tag: "jobs", filters: { fromDay: 2 }, rowCap: 50 }), "operator", null)).toBe(
      "Looked up: jobs, received from working day 2. Up to 50 rows.",
    );
  });

  it("names a sum and an export the card has no table for", () => {
    expect(
      lookedUp(
        query({ _tag: "cost", filters: {}, aggregate: { _tag: "Sum", field: "microUsd" }, rowCap: 50 }),
        "operator",
        null,
      ),
    ).toBe("Looked up: the cost of calls, with the sum of microUsd. Up to 50 rows.");
  });
});

describe("vocabulary (INV-21)", () => {
  it("the question pieces use none of the banned words", () => {
    const dir = resolve(import.meta.dirname, "../src/question");
    const banned = /\b(AI|assistant|thinks|smart|tier|router)\b/;
    for (const file of readdirSync(dir)) {
      const text = readFileSync(join(dir, file), "utf8");
      expect({ file, hit: banned.exec(text)?.[0] }).toEqual({ file, hit: undefined });
    }
    // The scan finds a planted word.
    expect(banned.test("an AI insight")).toBe(true);
  });
});
