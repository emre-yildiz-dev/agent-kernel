import { describe, expect, it } from "@effect/vitest";
import { strict } from "../src/decode.js";
import { Interpretation, MergedEntry, Precedent } from "../src/proposals.js";
import { ExportName, PlannedQuery } from "../src/query.js";
import { decode, decodes, UUID7 } from "./helpers.js";

const EXPORTS = ExportName.literals;

describe("the planned query (REQ-297)", () => {
  it("decodes a minimal query for every export, strictly", () => {
    for (const name of EXPORTS) {
      const query = { _tag: name, filters: {}, rowCap: 50 };
      expect(decode(PlannedQuery, query, strict), name).toEqual(query);
    }
  });

  it("decodes typed filters and a count or a sum", () => {
    const query = {
      _tag: "cost",
      filters: { fromDay: 1, toDay: 5, identity: "analyst", provider: "bedrock", purpose: "live" },
      aggregate: { _tag: "Sum", field: "microUsd" },
      rowCap: 10,
    };
    expect(decode(PlannedQuery, query, strict)).toEqual(query);
    expect(decodes(PlannedQuery, { _tag: "jobs", filters: {}, aggregate: { _tag: "Count" }, rowCap: 1 }, strict)).toBe(
      true,
    );
  });

  it("refuses an unknown export", () => {
    expect(decodes(PlannedQuery, { _tag: "users", filters: {}, rowCap: 10 }, strict)).toBe(false);
  });

  it("refuses a free-text filter", () => {
    expect(decodes(PlannedQuery, { _tag: "jobs", filters: { text: "lunch" }, rowCap: 10 }, strict)).toBe(false);
    expect(decodes(PlannedQuery, { _tag: "jobs", filters: { where: "1=1" }, rowCap: 10 }, strict)).toBe(false);
  });

  it("refuses a key outside the union at the top level, and a row cap out of range", () => {
    expect(decodes(PlannedQuery, { _tag: "jobs", filters: {}, rowCap: 10, sql: "x" }, strict)).toBe(false);
    expect(decodes(PlannedQuery, { _tag: "jobs", filters: {}, rowCap: 0 }, strict)).toBe(false);
    expect(decodes(PlannedQuery, { _tag: "jobs", filters: {}, rowCap: 501 }, strict)).toBe(false);
  });

  it("refuses the question purpose on metering exports, and a sum over an unknown field", () => {
    expect(decodes(PlannedQuery, { _tag: "energy", filters: { purpose: "question" }, rowCap: 10 }, strict)).toBe(false);
    const sum = { _tag: "cost", filters: {}, aggregate: { _tag: "Sum", field: "salary" }, rowCap: 10 };
    expect(decodes(PlannedQuery, sum, strict)).toBe(false);
  });

  it("carries its stable identifier", () => {
    expect(PlannedQuery.ast.annotations?.identifier).toBe("PlannedQuery");
  });

  it("REQ-548: decodes the field-free NoQuery strictly, and refuses a key on it", () => {
    expect(decode(PlannedQuery, { _tag: "NoQuery" }, strict)).toEqual({ _tag: "NoQuery" });
    expect(decodes(PlannedQuery, { _tag: "NoQuery", rowCap: 10 }, strict)).toBe(false);
    expect(decodes(PlannedQuery, { _tag: "NoQuery", nearest: "jobs" }, strict)).toBe(false);
  });
});

describe("no submitter in a query (REQ-298)", () => {
  it("refuses a submitter filter on every export", () => {
    for (const name of EXPORTS) {
      for (const key of ["submitter", "submitterId", "userId", "asker"]) {
        const query = { _tag: name, filters: { [key]: UUID7 }, rowCap: 10 };
        expect(decodes(PlannedQuery, query, strict), `${name}.${key}`).toBe(false);
      }
    }
  });
});

describe("shared proposals", () => {
  it("decode valid values strictly and refuse an extra key", () => {
    const precedent = { policyRef: "r1", ruling: "Counts as travel." };
    expect(decode(Precedent, precedent, strict)).toEqual(precedent);
    expect(decodes(Precedent, { ...precedent, approvedBy: "me" }, strict)).toBe(false);

    const merged = { statements: [{ text: "Travel is fine.", sourceIds: [UUID7] }] };
    expect(decode(MergedEntry, merged, strict)).toEqual(merged);
    expect(decodes(MergedEntry, { statements: [] }, strict)).toBe(false);
    expect(decodes(MergedEntry, { statements: [{ text: "x", sourceIds: [] }] }, strict)).toBe(false);

    const interpretation = { text: "Two jobs.", citedRowIds: ["row-1"] };
    expect(decode(Interpretation, interpretation, strict)).toEqual(interpretation);
    expect(decodes(Interpretation, { ...interpretation, figure: 2 }, strict)).toBe(false);
  });

  it("carry their stable identifiers", () => {
    expect(Precedent.ast.annotations?.identifier).toBe("Precedent");
    expect(MergedEntry.ast.annotations?.identifier).toBe("MergedEntry");
    expect(Interpretation.ast.annotations?.identifier).toBe("Interpretation");
  });
});
