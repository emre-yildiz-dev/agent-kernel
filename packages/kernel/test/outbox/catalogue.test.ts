/**
 * The question catalogue (story 68, REQ-304, REQ-358, AD-21 rule 8, INV-16, INV-24): the exports each role may plan a
 * query on; every line within its export's API roles; metering lines (energy, story 44; cost, story 45) operator-only;
 * no planned query names the purpose question; finance gets nothing, even from a catalogue that holds a line finance
 * may read.
 *
 * Rules, not lists: other stories add lines at the same time, so the operator's catalogue is never pinned exactly.
 */
import { describe, expect, it } from "@effect/vitest";
import { strict } from "@kernel/domain/decode";
import { ExportName, PlannedQuery } from "@kernel/domain/query";
import { Role } from "@kernel/domain/vocabulary";
import { catalogueOf, type QueryLine, type QuestionLines, questionCatalogue } from "@kernel/kernel/outbox/catalogue";
import { exportTable } from "@kernel/kernel/outbox/exports";
import { Effect, Schema } from "effect";

/** A line that is never run: only its presence counts for `catalogueOf`. */
const idleLine = <N extends ExportName>(): QueryLine<N> => ({ countName: "rows", rows: () => Effect.succeed([]) });

describe("catalogueOf (REQ-304)", () => {
  it("the employee has exactly jobs; finance has none; the operator has every line, each other one its alone", () => {
    expect(catalogueOf("employee")).toEqual(["jobs"]);
    expect(catalogueOf("finance")).toEqual([]);
    // Every line but jobs is the operator's alone: no other role's catalogue holds it.
    expect(catalogueOf("operator")).toEqual(Object.keys(questionCatalogue));
  });

  it("REQ-358: an employee's catalogue holds no trace", () => {
    expect(catalogueOf("employee")).not.toContain("trace");
  });

  it("REQ-327: the settings log is an operator's line only", () => {
    expect(exportTable.settingsLog.roles).toEqual(["operator"]);
    expect(catalogueOf("employee")).not.toContain("settingsLog");
    expect(catalogueOf("finance")).not.toContain("settingsLog");
  });

  it("every line is an export of the planned-query union, and each role's list stays within the export's API roles", () => {
    const planned = Object.keys(PlannedQuery.cases);
    for (const name of Object.keys(questionCatalogue)) {
      expect(ExportName.literals).toContain(name);
      expect(planned).toContain(name);
    }
    for (const role of Role.literals) {
      for (const name of catalogueOf(role)) expect(exportTable[name].roles, `${role} ${name}`).toContain(role);
    }
  });

  it("REQ-548: NoQuery is the one planned case that names no export, and no catalogue holds it", () => {
    const exports: ReadonlyArray<string> = ExportName.literals;
    expect(Object.keys(PlannedQuery.cases).filter((name) => !exports.includes(name))).toEqual(["NoQuery"]);
    for (const role of Role.literals) expect(catalogueOf(role) as ReadonlyArray<string>).not.toContain("NoQuery");
  });

  it("AD-21 rule 8, INV-24, REQ-327: energy and cost are lines for the operator only; employee and finance never plan them", () => {
    for (const name of ["energy", "cost"] as const) {
      expect(Object.keys(questionCatalogue), name).toContain(name);
      expect(exportTable[name].roles, name).toEqual(["operator"]);
      expect(catalogueOf("operator"), name).toContain(name);
      expect(catalogueOf("employee"), name).not.toContain(name);
      expect(catalogueOf("finance"), name).not.toContain(name);
    }
  });

  it("REQ-309: a planned energy or cost query refuses the purpose question; live, shadow and replay decode", () => {
    for (const tag of ["energy", "cost"] as const) {
      const planned = (purpose: string) => ({ _tag: tag, filters: { purpose }, rowCap: 50 });
      expect(() => Schema.decodeUnknownSync(PlannedQuery, strict)(planned("question")), tag).toThrow();
      for (const purpose of ["live", "shadow", "replay"]) {
        expect(Schema.decodeUnknownSync(PlannedQuery, strict)(planned(purpose))).toEqual(planned(purpose));
      }
    }
  });

  it("INV-16: finance gets [] even from a catalogue holding a finance-readable line", () => {
    const lines: QuestionLines = { ...questionCatalogue, memory: idleLine<"memory">() };
    expect(exportTable.memory.roles).toContain("finance");
    expect(catalogueOf("finance", lines)).toEqual([]);
    // The same line is in the operator's catalogue, which reads `memory` through the API too.
    expect(catalogueOf("operator", lines)).toEqual(Object.keys(lines));
    expect(catalogueOf("employee", lines)).toEqual(["jobs"]);
  });

  it("a line whose export the role may not read through the API is not in its catalogue", () => {
    const lines: QuestionLines = { evals: idleLine<"evals">() };
    expect(catalogueOf("employee", lines)).toEqual([]);
    expect(catalogueOf("operator", lines)).toEqual(["evals"]);
  });
});
