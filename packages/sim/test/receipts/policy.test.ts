import { describe, expect, it } from "@effect/vitest";
import { Policy } from "@kernel/receipts/policy";
import { simPolicy } from "@kernel/sim/receipts/policy";
import { Exit, Schema } from "effect";

describe("the simulation's policy", () => {
  it("decodes as the receipt pack's Policy", () => {
    expect(Exit.isSuccess(Schema.decodeUnknownExit(Policy)(simPolicy))).toBe(true);
  });

  it("is in TRY and maps every class to one of its clauses", () => {
    expect(simPolicy.currency).toBe("TRY");
    const clauses = new Set(simPolicy.clauses.map((c) => c.id));
    for (const clause of Object.values(simPolicy.classes)) expect(clauses.has(clause)).toBe(true);
  });
});
