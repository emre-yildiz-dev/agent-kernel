/** Story 52, REQ-204, REQ-554: the seed's check of the gate gives every reason it fails. */
import { describe, expect, it } from "@effect/vitest";
import { BundleVersionId, PromotionId } from "@kernel/domain/ids";
import type { EvalsExport, EvalsRow } from "@kernel/domain/messages/out/exports/evals";
import { gateVerdictOf } from "@kernel/sim/seed/check";
import { DRILL_KIND } from "@kernel/sim/seed/history";

const VERSION = BundleVersionId.make("0193b7e2-0000-7000-8000-000000000052");
const count = (value: number) => ({ value, label: "counted" as const });

const evals = (
  state: "replaying" | "awaiting-signature" | "refused",
  gate?: { readonly errors: number; readonly passed: boolean; readonly notEnough: boolean; readonly look?: number },
): EvalsExport => {
  const row: EvalsRow = {
    bundleVersionId: VERSION,
    kind: DRILL_KIND,
    judged: count(0),
    countedErrors: count(0),
    replayed: count(500),
    earned: false,
    alarm: false,
    upperBound: { value: 1, label: "estimated" },
    ...(gate?.look === undefined ? {} : { look: count(gate.look) }),
    ...(gate === undefined
      ? {}
      : {
          gate: {
            countedErrors: count(gate.errors),
            passed: gate.passed,
            notEnoughEvidence: gate.notEnough,
            misassignedGolden: count(0),
          },
        }),
  };
  return {
    _tag: "evals",
    rows: [row],
    promotions: [
      {
        promotionId: PromotionId.make("0193b7e2-0000-7000-8000-000000000053"),
        bundleVersionId: VERSION,
        state,
        kinds: [],
      },
    ],
  };
};

describe("gateVerdictOf (REQ-204, REQ-554)", () => {
  it("waits while the promotion replays, or before it exists", () => {
    expect(gateVerdictOf(evals("replaying"), VERSION)._tag).toBe("StillReplaying");
    expect(gateVerdictOf({ _tag: "evals", rows: [], promotions: [] }, VERSION)._tag).toBe("StillReplaying");
  });

  it("passes at the first look with none wrong, and gives the look's judged count", () => {
    expect(
      gateVerdictOf(evals("awaiting-signature", { errors: 0, passed: true, notEnough: false, look: 437 }), VERSION),
    ).toEqual({ _tag: "Passed", judged: 437 });
  });

  it("gives both reasons when one is wrong and the pool ran out", () => {
    expect(gateVerdictOf(evals("refused", { errors: 1, passed: false, notEnough: true }), VERSION)).toEqual({
      _tag: "Failed",
      reasons: ["WrongAcceptance", "TooFewJudgedAcceptances"],
    });
  });

  it("gives each reason alone", () => {
    expect(gateVerdictOf(evals("refused", { errors: 0, passed: false, notEnough: true }), VERSION)).toEqual({
      _tag: "Failed",
      reasons: ["TooFewJudgedAcceptances"],
    });
    expect(
      gateVerdictOf(evals("awaiting-signature", { errors: 1, passed: true, notEnough: false, look: 636 }), VERSION),
    ).toEqual({ _tag: "Failed", reasons: ["WrongAcceptance"] });
  });

  it("fails a refused promotion whose gate passed the kind (the cap on earned kinds)", () => {
    expect(gateVerdictOf(evals("refused", { errors: 0, passed: true, notEnough: false, look: 437 }), VERSION)).toEqual({
      _tag: "Failed",
      reasons: ["PromotionRefused"],
    });
  });

  it("counts no gate for the kind as too few judged acceptances", () => {
    expect(gateVerdictOf(evals("refused"), VERSION)).toEqual({ _tag: "Failed", reasons: ["TooFewJudgedAcceptances"] });
  });
});
