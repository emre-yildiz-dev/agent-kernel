/**
 * Energy exports for the energy screen's tests (story 44), decoded through the domain's own Schema, so a fixture the
 * server could not send fails here first. Rows arrive out of working-day order and with mixed labels on purpose: the
 * screen must draw each as sent.
 */
import { EnergyExport } from "@kernel/domain/messages/out/exports/energy";
import { Schema } from "effect";

export const PRICE_LIST = "01890a5d-ac96-774b-bcce-b302099a8059";
export const PRICE_LIST_B = "01890a5d-ac96-774b-bcce-b302099a805a";
export const QUESTION = "01890a5d-ac96-774b-bcce-b302099a8099";

const money = (microUsd: number, label = "converted", priceListVersionId = PRICE_LIST) => ({
  microUsd,
  label,
  priceListVersionId,
});
const counted = (value: number) => ({ value, label: "counted" });

/** Fuel over three days at the teacher level and live; one shadow row; one row of another kind; no kind; no level. */
export const energyJson = {
  _tag: "energy",
  perDecision: [
    { workingDay: 3, kind: "fuel", level: "teacher", purpose: "live", decisions: counted(268), energy: money(9153) },
    { workingDay: 1, kind: "fuel", level: "teacher", purpose: "live", decisions: counted(266), energy: money(9149) },
    {
      workingDay: 2,
      kind: "fuel",
      level: "teacher",
      purpose: "live",
      decisions: counted(271),
      energy: money(11057, "estimated", PRICE_LIST_B),
    },
    { workingDay: 2, kind: "fuel", level: "student", purpose: "shadow", decisions: counted(12), energy: money(531) },
    { workingDay: 2, kind: "taxi", level: "student", purpose: "live", decisions: counted(44), energy: money(8652) },
    { workingDay: 3, purpose: "live", decisions: counted(2), energy: money(77) },
  ],
  withoutDecision: [{ workingDay: 2, kind: "fuel", purpose: "live", jobs: counted(3), energy: money(1907) }],
  unallocatedReplay: [{ workingDay: 3, kind: "meal", energy: money(412) }],
  decisionsWithoutEnergy: [{ workingDay: 1, kind: "taxi", level: "teacher", decisions: counted(5) }],
  unpricedCalls: { value: 4, label: "counted" },
  humanMinutes: [
    { workingDay: 2, minutes: { value: 120, label: "estimated" } },
    { workingDay: 1, minutes: { value: 38, label: "estimated" } },
  ],
  perQuestion: [{ questionId: QUESTION, cost: money(7100), workingDay: 2 }],
  distillation: [],
};

export const energy = Schema.decodeUnknownSync(EnergyExport)(energyJson);

/** An export with nothing in it: the empty state. */
export const emptyEnergyJson = {
  _tag: "energy",
  perDecision: [],
  withoutDecision: [],
  unallocatedReplay: [],
  decisionsWithoutEnergy: [],
  unpricedCalls: { value: 0, label: "counted" },
  humanMinutes: [],
  perQuestion: [],
  distillation: [],
};

export const emptyEnergy = Schema.decodeUnknownSync(EnergyExport)(emptyEnergyJson);

/** Only the sums: the optional fields left out. */
export const bareEnergy = Schema.decodeUnknownSync(EnergyExport)({
  _tag: "energy",
  perDecision: [energyJson.perDecision[1]],
  humanMinutes: [],
  perQuestion: [],
  distillation: [],
});

/** `energyJson`'s perDecision rows with the energy of row `i` given `bases[i]` (story 63); `undefined` leaves it billed. */
const withBases = (bases: ReadonlyArray<string | undefined>) =>
  energyJson.perDecision.map((row, index) => {
    const basis = bases[index];
    return basis === undefined ? row : { ...row, energy: { ...row.energy, basis } };
  });

/** Every energy sum converted through a subscription's list price (story 63, REQ-592). */
export const listPriceEnergy = Schema.decodeUnknownSync(EnergyExport)({
  ...energyJson,
  perDecision: withBases(energyJson.perDecision.map(() => "list-price equivalent")),
});

/**
 * Day 3's fuel row list-price equivalent, day 1's billed, both converted through `PRICE_LIST`; day 2's estimated row
 * partly list-price equivalent. The rest billed.
 */
export const mixedBasisEnergy = Schema.decodeUnknownSync(EnergyExport)({
  ...energyJson,
  perDecision: withBases(["list-price equivalent", undefined, "includes list-price equivalent"]),
});
