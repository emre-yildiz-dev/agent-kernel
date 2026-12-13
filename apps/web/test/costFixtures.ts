/**
 * The Cost screen's fixtures (story 45): a `cost` export and an `energy` export as the server encodes them, each
 * checked against the API's own Schema so the screen is tested on values the kernel could send.
 *
 * Day 13 holds a priced student reader, a teacher chooser in shadow, a reader row whose calls carried no tokens and no
 * cost (INV-9: absent, never 0), the scoring model's row (no level, no runs), one budget stop, two calls without a
 * provider report, and one priced question in `perQuestion`.
 */
import { CostExport } from "@kernel/domain/messages/out/exports/cost";
import { EnergyExport } from "@kernel/domain/messages/out/exports/energy";
import { Schema } from "effect";

const id = (n: number) => `01a26cee-76f6-7155-8ce3-4ab4aa45${n.toString(16).padStart(4, "0")}`;

export const PRICES = id(0xe1);
export const JOB = id(0x10);
export const STOPPED_RUN = id(0x20);
export const NO_END_CALL = id(0x30);
export const NO_USAGE_CALL = id(0x31);
export const QUESTION = id(0x40);

const counted = (value: number) => ({ value, label: "counted" });
const tokens = (value: number) => ({ value, label: "estimated", source: "scripted" });
const money = (microUsd: number) => ({ microUsd, label: "converted", priceListVersionId: PRICES });

export const costJson = {
  _tag: "cost",
  rows: [
    {
      identity: "reader",
      model: { provider: "scripted", modelId: "student-13" },
      level: "student",
      purpose: "live",
      calls: counted(376),
      runs: counted(372),
      budgetStops: counted(1),
      unreported: counted(0),
      inputTokens: tokens(691380),
      outputTokens: tokens(78865),
      cost: money(151026),
    },
    {
      identity: "chooser",
      model: { provider: "scripted", modelId: "teacher-13" },
      level: "teacher",
      purpose: "shadow",
      calls: counted(4),
      runs: counted(4),
      budgetStops: counted(0),
      unreported: counted(0),
      inputTokens: tokens(1200),
      outputTokens: tokens(80),
      cost: money(3200),
    },
    {
      identity: "reader",
      model: { provider: "bedrock", modelId: "teacher-13" },
      level: "teacher",
      purpose: "live",
      calls: counted(2),
      runs: counted(1),
      budgetStops: counted(0),
      unreported: counted(2),
    },
    {
      identity: "scoring model",
      model: { provider: "scripted", modelId: "jev-13" },
      purpose: "live",
      calls: counted(1143),
      runs: counted(0),
      budgetStops: counted(0),
      unreported: counted(0),
      inputTokens: tokens(1120500),
      outputTokens: tokens(0),
      cost: money(47061),
    },
  ],
  budgetStops: [
    {
      runId: STOPPED_RUN,
      identity: "reader",
      level: "student",
      purpose: "live",
      model: { provider: "scripted", modelId: "student-13" },
      workingDay: 13,
      at: "2026-12-14T07:12:48.000Z",
      jobId: JOB,
    },
  ],
  unreportedCalls: [
    {
      callId: NO_END_CALL,
      identity: "reader",
      level: "teacher",
      purpose: "live",
      model: { provider: "bedrock", modelId: "teacher-13" },
      workingDay: 13,
      at: "2026-12-14T09:05:27.000Z",
      jobId: JOB,
      answered: false,
    },
    {
      callId: NO_USAGE_CALL,
      identity: "reader",
      level: "teacher",
      purpose: "live",
      model: { provider: "bedrock", modelId: "teacher-13" },
      workingDay: 13,
      at: "2026-12-14T09:06:00.000Z",
      answered: true,
    },
  ],
};

export const emptyCostJson = { _tag: "cost", rows: [], budgetStops: [], unreportedCalls: [] };

export const energyJson = {
  _tag: "energy",
  perDecision: [],
  humanMinutes: [],
  perQuestion: [{ questionId: QUESTION, workingDay: 13, cost: money(8940) }],
  distillation: [],
};

export const emptyEnergyJson = { ...energyJson, perQuestion: [] };

/** `costJson` with the cost of each row that has one given `bases[i]` (story 63); `undefined` leaves it billed. */
const withBases = (bases: ReadonlyArray<string | undefined>) => ({
  ...costJson,
  rows: costJson.rows.map((row, index) => {
    const basis = bases[index];
    return row.cost === undefined || basis === undefined ? row : { ...row, cost: { ...row.cost, basis } };
  }),
});

/** Every cost of the day converted through a subscription's list price (story 63, REQ-592). */
export const listPriceCostJson = withBases([
  "list-price equivalent",
  "list-price equivalent",
  undefined,
  "list-price equivalent",
]);

/** The reader's cost list-price equivalent, every other cost billed: a row's calls share one price, so one basis. */
export const mixedBasisCostJson = withBases(["list-price equivalent", undefined, undefined, undefined]);

// The fixtures are values the kernel could send.
const decodeCost = Schema.decodeUnknownSync(Schema.toCodecJson(CostExport));
const decodeEnergy = Schema.decodeUnknownSync(Schema.toCodecJson(EnergyExport));
decodeCost(costJson);
decodeCost(emptyCostJson);
decodeCost(listPriceCostJson);
decodeCost(mixedBasisCostJson);
decodeEnergy(energyJson);
decodeEnergy(emptyEnergyJson);
