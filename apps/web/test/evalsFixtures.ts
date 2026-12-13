/**
 * `evals` exports for the evals screen's tests (story 55), decoded through the domain's own Schema, so a fixture the
 * server could not send fails here first. Two student versions of two kinds: version 12 earned fuel, signed by Mert,
 * and the alarm demoted it; version 13 passed fuel at the second look and awaits a signature. One working day of golden
 * receipts.
 */
import { EvalsExport } from "@kernel/domain/messages/out/exports/evals";
import { Schema } from "effect";
import { settingsLogJson } from "./settingsFixtures.js";

export const ANCHOR = "2026-11-26";

export const ELIF = "01890a5d-ac96-774b-bcce-b30209960001";
export const MERT = "01890a5d-ac96-774b-bcce-b30209960002";

export const V12 = "01890a5d-ac96-774b-bcce-b30209964012";
export const V13 = "01890a5d-ac96-774b-bcce-b30209964013";
export const P12 = "01890a5d-ac96-774b-bcce-b30209965012";
export const P13 = "01890a5d-ac96-774b-bcce-b30209965013";

export const FUEL = "fuel/1000-5000/4.4";
export const TAXI = "taxi/0-1000/4.1";

/**
 * The kernel's bounds for these pools, as `clopperPearsonUpper(errors, judged, 0.95)` of `packages/kernel/src/rules/
 * stats.ts` returns them (computed once, hard-coded: the web app imports nothing of the kernel).
 */
export const BOUND_0_437 = 0.0068317791561225295;
export const BOUND_2_73 = 0.08374086267128898;
export const BOUND_1_655 = 0.007221875608795601;
export const BOUND_3_81 = 0.09294743944370319;

const counted = (value: number) => ({ value, label: "counted" });
const estimated = (value: number) => ({ value, label: "estimated" });

const v12Fuel = {
  bundleVersionId: V12,
  kind: FUEL,
  judged: counted(437),
  countedErrors: counted(0),
  replayed: counted(437),
  look: counted(437),
  signer: MERT,
  earned: false,
  alarm: true,
  upperBound: estimated(BOUND_0_437),
  gate: { countedErrors: counted(0), passed: true, notEnoughEvidence: false, misassignedGolden: counted(0) },
};

const v12Taxi = {
  bundleVersionId: V12,
  kind: TAXI,
  judged: counted(73),
  countedErrors: counted(2),
  replayed: counted(0),
  signer: MERT,
  earned: false,
  alarm: false,
  upperBound: estimated(BOUND_2_73),
};

const v13Fuel = {
  bundleVersionId: V13,
  kind: FUEL,
  judged: counted(655),
  countedErrors: counted(1),
  replayed: counted(655),
  look: counted(636),
  earned: false,
  alarm: false,
  upperBound: estimated(BOUND_1_655),
  gate: { countedErrors: counted(1), passed: true, notEnoughEvidence: false, misassignedGolden: counted(0) },
};

const v13Taxi = {
  bundleVersionId: V13,
  kind: TAXI,
  judged: counted(81),
  countedErrors: counted(3),
  replayed: counted(73),
  earned: false,
  alarm: false,
  upperBound: estimated(BOUND_3_81),
  gate: { countedErrors: counted(0), passed: false, notEnoughEvidence: true, misassignedGolden: counted(1) },
};

const history = [
  { workingDay: 6, kind: FUEL, change: "signed", bundleVersionId: V12, by: MERT },
  { workingDay: 11, kind: FUEL, change: "demoted", bundleVersionId: V12 },
];

/** Elif published both versions: version 12 on working day 5, version 13 on working day 12. */
const versions = [
  { bundleVersionId: V12, publishedBy: ELIF, workingDay: 5 },
  { bundleVersionId: V13, publishedBy: ELIF, workingDay: 12 },
];

export const golden = [{ workingDay: 10, judged: counted(6), agree: counted(5), otherKind: counted(0) }];

/** Version 13 awaits a signature; fuel is demoted. */
export const awaitingJson = () => ({
  _tag: "evals",
  rows: [v12Fuel, v12Taxi, v13Fuel, v13Taxi],
  promotions: [
    { promotionId: P12, bundleVersionId: V12, state: "signed", kinds: [FUEL] },
    { promotionId: P13, bundleVersionId: V13, state: "awaiting-signature", kinds: [FUEL] },
  ],
  history,
  golden,
  versions,
});

/** After Mert signed version 13: live, fuel earned by it. */
export const signedJson = () => ({
  _tag: "evals",
  rows: [
    // The kernel keeps the old version's alarm for good.
    v12Fuel,
    v12Taxi,
    { ...v13Fuel, signer: MERT, earned: true },
    { ...v13Taxi, signer: MERT },
  ],
  promotions: [
    { promotionId: P12, bundleVersionId: V12, state: "signed", kinds: [FUEL] },
    { promotionId: P13, bundleVersionId: V13, state: "signed", kinds: [FUEL] },
  ],
  history: [...history, { workingDay: 13, kind: FUEL, change: "signed", bundleVersionId: V13, by: MERT }],
  golden,
  versions,
});

/** A new database: nothing judged, no golden day. The kernel always sends `history` and `golden`. */
export const emptyJson = () => ({ _tag: "evals", rows: [], promotions: [], history: [], golden: [], versions: [] });

/** Version 13's promotion refused by the kernel, with `reason`. */
export const refusedJson = (reason: "earned-kinds-cap" | "no-kind-passed" | "signature-refused") => ({
  ...awaitingJson(),
  promotions: [
    { promotionId: P12, bundleVersionId: V12, state: "signed", kinds: [FUEL] },
    { promotionId: P13, bundleVersionId: V13, state: "refused", kinds: [FUEL], refusal: reason },
  ],
});

/** The settings log with the two versions as its bundles, newest last. */
export const evalsLogJson = () => ({
  ...settingsLogJson(),
  bundles: [
    {
      bundleVersionId: V12,
      model: { provider: "opencode-go", modelId: "deepseek-v4.1-flash" },
      memoryVersionId: "01890a5d-ac96-774b-bcce-b30209966008",
      at: "2026-12-02T08:00:00.000Z",
    },
    {
      bundleVersionId: V13,
      model: { provider: "opencode-go", modelId: "deepseek-v4.1-flash" },
      memoryVersionId: "01890a5d-ac96-774b-bcce-b30209966009",
      at: "2026-12-11T08:00:00.000Z",
    },
  ],
});

// Every fixture decodes as the server would send it.
const decode = Schema.decodeUnknownSync(Schema.toCodecJson(EvalsExport));
export const awaiting = decode(awaitingJson());
export const signed = decode(signedJson());
decode(emptyJson());
decode(refusedJson("earned-kinds-cap"));
