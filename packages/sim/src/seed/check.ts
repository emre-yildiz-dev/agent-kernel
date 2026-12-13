/**
 * The seed's check of the gate (story 52, REQ-203, REQ-204, REQ-554): from the evals export, whether the weak version's
 * promotion passed the gate for the drill's kind with at least 437 judged acceptances and none of them wrong. It
 * reports EVERY reason it fails, not only the first.
 *
 * It reads the gate of the version's latest promotion (`row.gate`, `row.look`): the row's top-level `judged` and
 * `countedErrors` count the jobs the version DECIDED, which for a version that never went live are none.
 *
 * Pure: values in, a value out.
 */
import type { BundleVersionId } from "@kernel/domain/ids";
import type { EvalsExport } from "@kernel/domain/messages/out/exports/evals";
import { DRILL_KIND } from "./history.js";

/** The first look of the gate: 0 wrong acceptances in 437 judged (H20). */
export const FIRST_LOOK = 437;

/** Why the seed's history cannot pass the gate. */
export type GateReason = "WrongAcceptance" | "TooFewJudgedAcceptances" | "PromotionRefused";

/** The gate's verdict for the seed. */
export type GateVerdict =
  | { readonly _tag: "Passed"; readonly judged: number }
  | { readonly _tag: "StillReplaying" }
  | { readonly _tag: "Failed"; readonly reasons: readonly [GateReason, ...Array<GateReason>] };

/** The verdict of the gate for `versionId` on the drill's kind, as `evals` shows it now. */
export const gateVerdictOf = (evals: EvalsExport, versionId: BundleVersionId): GateVerdict => {
  const promotions = evals.promotions.filter((promotion) => promotion.bundleVersionId === versionId);
  const latest = promotions.at(-1);
  if (latest === undefined || latest.state === "replaying") return { _tag: "StillReplaying" };

  const row = evals.rows.find((candidate) => candidate.bundleVersionId === versionId && candidate.kind === DRILL_KIND);
  const gate = row?.gate;
  const wrong = gate?.countedErrors.value ?? 0;
  const look = row?.look?.value ?? 0;
  const reasons: Array<GateReason> = [];
  if (wrong > 0) reasons.push("WrongAcceptance");
  // Not enough judged acceptances: no gate for the kind, the pool ran out, or no look was met.
  if (
    gate === undefined ||
    gate.notEnoughEvidence ||
    (!gate.passed && wrong === 0) ||
    (gate.passed && look < FIRST_LOOK)
  ) {
    reasons.push("TooFewJudgedAcceptances");
  }
  // A refusal the gate's figures do not explain (the cap on earned kinds): no promotion the drill can sign.
  if (latest.state === "refused" && reasons.length === 0) reasons.push("PromotionRefused");
  const [first, ...rest] = reasons;
  if (first !== undefined) return { _tag: "Failed", reasons: [first, ...rest] };
  return { _tag: "Passed", judged: look };
};
