/**
 * Drill exports for the drill screen's tests (story 56), decoded through the domain's own Schema, so a fixture the
 * server could not send fails here first. The figures echo mockup 09: version 11 live from working day 0, version 12
 * signed on working day 6, energy per decision falling on the student's days, the alarm at the close of working day 11.
 */
import { DrillExport } from "@kernel/domain/messages/out/exports/drill";
import { EvalsExport } from "@kernel/domain/messages/out/exports/evals";
import { Schema } from "effect";

export const ANCHOR = "2026-11-26";
export const PRICE_LIST = "01890a5d-ac96-774b-bcce-b302099a8059";
export const V11 = "01890a5d-ac96-774b-bcce-b302099a8011";
export const V12 = "01890a5d-ac96-774b-bcce-b302099a8012";
export const FUEL = "fuel/1000-5000";

const counted = (value: number) => ({ value, label: "counted" });
const money = (microUsd: number) => ({ microUsd, label: "converted", priceListVersionId: PRICE_LIST });

/** Energy per decision by working day; day 0 (the seed) reports none. */
const energy: ReadonlyArray<number | undefined> = [
  undefined,
  9149,
  9152,
  9151,
  9151,
  9148,
  11057,
  1440,
  1439,
  1443,
  1439,
  1441,
];
/** Judged acceptances and counted errors by working day. */
const judged = [700, 0, 0, 0, 0, 0, 0, 60, 60, 60, 60, 60];
const errors = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 2, 3];

/** Story 56: the running totals of the version live on `day`, as the export sends them (V12 signed on day 6). */
const sinceOf = (day: number) => {
  const from = day < 6 ? 0 : 6;
  let judgedSum = 0;
  let errorsSum = 0;
  for (let d = from; d <= day; d++) {
    judgedSum += judged[d] ?? 0;
    errorsSum += errors[d] ?? 0;
  }
  return { judged: counted(judgedSum), countedErrors: counted(errorsSum) };
};

const rowOf = (day: number, closed: boolean) => ({
  workingDay: day,
  ...(energy[day] === undefined ? {} : { energyPerDecision: money(energy[day] as number) }),
  judged: counted(judged[day] ?? 0),
  countedErrors: counted(errors[day] ?? 0),
  alarm: day === 11,
  demoted: day === 11 ? [FUEL] : [],
  bundleVersionId: day < 6 ? V11 : V12,
  ...(closed ? { closeAttempt: counted(1) } : {}),
  decisions: counted(260 + day),
  sinceSigning: sinceOf(day),
});

export const JOB_1 = "01890a5d-ac96-774b-bcce-b302099a8101";
export const JOB_2 = "01890a5d-ac96-774b-bcce-b302099a8102";

/** The drill done: working days 0 to 11, the alarm and the demotion on the last; day 11 closed. */
export const doneJson = {
  _tag: "drill",
  rows: Array.from({ length: 12 }, (_, day) => rowOf(day, true)),
  overturned: [
    { jobId: JOB_1, workingDay: 8, bundleVersionId: V12 },
    { jobId: JOB_2, workingDay: 10, bundleVersionId: V12 },
  ],
  secondOperatorChanges: counted(0),
};

export const SIGNER = "01890a5d-ac96-774b-bcce-b302099a8201";
export const PUBLISHER = "01890a5d-ac96-774b-bcce-b302099a8202";

/** The evals export after the drill: V12 passed fuel's gate at the look of 437, signed (REQ-568). */
export const evalsJson = {
  _tag: "evals",
  rows: [
    {
      bundleVersionId: V12,
      kind: FUEL,
      judged: counted(437),
      countedErrors: counted(0),
      replayed: counted(437),
      look: counted(437),
      signer: SIGNER,
      earned: false,
      alarm: true,
      upperBound: { value: 0.0068, label: "estimated" },
      gate: { countedErrors: counted(0), passed: true, notEnoughEvidence: false, misassignedGolden: counted(0) },
    },
    // Another version, and a row with no look: neither is V12's promotion.
    {
      bundleVersionId: V11,
      kind: FUEL,
      judged: counted(10),
      countedErrors: counted(0),
      replayed: counted(10),
      earned: false,
      alarm: false,
      upperBound: { value: 0.3, label: "estimated" },
    },
  ],
  promotions: [],
  // Story 55 (REQ-562): who published each version; V12 by an operator on day 5.
  versions: [
    { bundleVersionId: V11, publishedBy: "bootstrap", workingDay: 0 },
    { bundleVersionId: V12, publishedBy: PUBLISHER, workingDay: 5 },
  ],
};

export const evals = Schema.decodeUnknownSync(EvalsExport)(evalsJson);

/**
 * The drill done as the real export ends: after the close of day 11 the record is at working day 12, so the export adds
 * day 12, open, with nothing recorded but the version carried over. The screen ends at day 11.
 */
export const doneWithOpenDayJson = {
  _tag: "drill",
  rows: [
    ...doneJson.rows,
    { workingDay: 12, judged: counted(0), countedErrors: counted(0), alarm: false, demoted: [], bundleVersionId: V12 },
  ],
};

/** The drill under way: working days 0 to 9, no alarm; day 9 not closed yet. */
export const runningJson = {
  _tag: "drill",
  rows: Array.from({ length: 10 }, (_, day) => rowOf(day, day < 9)),
};

/** No drill: no row. */
export const emptyJson = { _tag: "drill", rows: [] };

/** A bootstrapped database with no drill: day 0, saying nothing but its close. */
export const quietJson = {
  _tag: "drill",
  rows: [
    {
      workingDay: 0,
      judged: counted(0),
      countedErrors: counted(0),
      alarm: false,
      demoted: [],
      closeAttempt: counted(1),
    },
  ],
};

/**
 * Story 101 (REQ-594): the drill done with the student on an OpenCode-Go-style subscription: every day's energy per
 * decision priced from a list-price-equivalent entry, still `converted`.
 */
export const subscriptionJson = {
  ...doneJson,
  rows: doneJson.rows.map((row) =>
    row.energyPerDecision === undefined
      ? row
      : { ...row, energyPerDecision: { ...row.energyPerDecision, basis: "list-price equivalent" } },
  ),
};

/** Story 101: billed days 0 to 6, list-price-equivalent days 7 to 11, as a teacher on Bedrock then a student. */
export const mixedBasisJson = {
  ...doneJson,
  rows: doneJson.rows.map((row) =>
    row.energyPerDecision === undefined || row.workingDay < 7
      ? row
      : { ...row, energyPerDecision: { ...row.energyPerDecision, basis: "list-price equivalent" } },
  ),
};

export const done = Schema.decodeUnknownSync(DrillExport)(doneJson);
Schema.decodeUnknownSync(DrillExport)(subscriptionJson);
Schema.decodeUnknownSync(DrillExport)(mixedBasisJson);
export const running = Schema.decodeUnknownSync(DrillExport)(runningJson);
Schema.decodeUnknownSync(DrillExport)(emptyJson);
Schema.decodeUnknownSync(DrillExport)(quietJson);
