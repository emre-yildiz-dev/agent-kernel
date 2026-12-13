/**
 * The analyst's default instructions (story 69, AD-21): the receipt pack's default bundle and the stub pack's carry
 * instructions for every identity the kernel runs on a bundle version: the pack's two and the analyst. The distiller's
 * text is story 59's (deferred there). The receipt pack's analyst text holds no scripted keyword, so the scripted
 * planner (which reads the question's own message only) could not be steered by it either way.
 */
import { describe, expect, it } from "@effect/vitest";
import { receiptPack } from "@kernel/test-utils/receiptPack";
import { exportOf } from "@kernel/test-utils/scriptedProvider";
import { stubPack } from "@kernel/test-utils/stubPack";

const identitiesOf = (pack: typeof receiptPack | typeof stubPack) => [
  pack.schemas.extraction.name,
  pack.schemas.decision.name,
  "analyst",
];

describe("the default instructions cover every identity run on a bundle", () => {
  it("the receipt pack and the stub pack each hold a text for the pack's two identities and the analyst", () => {
    for (const pack of [receiptPack, stubPack]) {
      const instructions: { readonly [identity: string]: string } = pack.defaults.instructions;
      for (const identity of identitiesOf(pack))
        expect(instructions[identity]?.length ?? 0, identity).toBeGreaterThan(0);
    }
  });

  it("the analyst's text has a planning part and an interpreting part, and names no export keyword", () => {
    const text = receiptPack.defaults.instructions.analyst;
    expect(text.startsWith("PLANNING.")).toBe(true);
    expect(text).toContain("\nINTERPRETING.");
    expect(text).toContain("NoQuery");
    expect(exportOf(text)).toBeUndefined();
  });
});
