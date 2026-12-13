/**
 * The setting values (story 12, REQ-080): one field per setting of the architecture's PoC defaults. Model references
 * are not values (see `Settings.models`). The limits a bundle version holds are the pack's bundle values, not settings.
 */
import { JobId } from "@kernel/domain/ids";
import { NonNegativeInt, Probability } from "@kernel/domain/numbers";
import { type DomainPack, outcomeOf } from "@kernel/domain/pack";
import { IdentityName, Kind } from "@kernel/domain/vocabulary";
import { Schema } from "effect";

const Percent = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 }));
const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

/** Burn-in steps by judged count. Each step's `untilJudged` lies above the one before it (REQ-463). */
const BurnInSteps = Schema.Array(Schema.Struct({ untilJudged: PositiveInt, percent: Percent })).check(
  Schema.makeFilter(
    (steps) =>
      steps.every((step, i) => i === 0 || step.untilJudged > (steps[i - 1]?.untilJudged ?? 0)) ||
      "burn-in steps must strictly ascend by untilJudged",
    { expected: "burn-in steps that strictly ascend" },
  ),
);

export const SettingValues = Schema.Struct({
  /** Intake passes at this scoring-model probability or more. */
  intakeThreshold: Probability,
  /** The sampling rate of an earned kind by judged count since it was earned, then the rate after the last step. */
  burnIn: Schema.Struct({
    steps: BurnInSteps,
    thenPercent: Percent,
  }),
  /** Items finance judges in a working day. */
  queueCapacity: NonNegativeInt,
  /** The kinds an operator names as being earned. */
  kindsBeingEarned: Schema.Array(Kind),
  /** Mixed-in items on top of the solo sample, as a percent of it. */
  mixedInPercent: Percent,
  /** The golden set: jobs with a known kind and a known answer (REQ-537). `goldenSetOf(pack)` reads the answer. */
  goldenSet: Schema.Array(Schema.Struct({ jobId: JobId, kind: Kind, answer: Schema.NonEmptyString })),
  /** The cap on earned kinds. */
  earnedKindsCap: NonNegativeInt,
  /** Precedents per kind before memory refuses a write. */
  precedentCapacity: PositiveInt,
  /** The rolling window of the judged pool, in working days. */
  rollingWindowDays: PositiveInt,
  /** A run's budget limit in micro-USD: per identity name, else the default. */
  runBudgets: Schema.Struct({
    defaultMicroUsd: NonNegativeInt,
    byIdentity: Schema.Record(IdentityName, NonNegativeInt),
  }),
  /** Call timeouts in milliseconds. */
  callTimeouts: Schema.Struct({ studentMs: PositiveInt, teacherMs: PositiveInt, scoringMs: PositiveInt }),
  /** Retries of a transient provider error. */
  transientRetries: NonNegativeInt,
  /** Minutes after the workflow's first step before the watchdog hands a job off. */
  watchdogMinutes: PositiveInt,
  /** Real provider cost per real UTC day, in micro-USD. */
  dailyCapMicroUsd: NonNegativeInt,
  /** The largest image accepted, in bytes as received. */
  imageMaxBytes: PositiveInt,
  /**
   * The input tokens a call's pre-call estimate counts per image, with no tokenizer (AD-8). The default, 3,300, is the
   * largest accepted image (1,568 × 1,568 pixels) over 750: one flat estimate, labelled estimated.
   */
  imageEstimateTokens: NonNegativeInt,
  /** Rows a question's query may return. */
  questionRowCap: PositiveInt,
  /** Questions a person may ask per real day. */
  questionsPerDay: NonNegativeInt,
});
export type SettingValues = typeof SettingValues.Type;

/**
 * The golden set as a pack reads it (REQ-537): each entry's known answer is one of the pack's outcomes. The operator
 * change store decodes a `goldenSet` value with it (`settingCodecOf`).
 */
export const goldenSetOf = <P extends DomainPack>(pack: P) =>
  Schema.Array(Schema.Struct({ jobId: JobId, kind: Kind, answer: outcomeOf(pack) }));

/** The PoC defaults. Run budgets are start values: the defaults name none. */
export const defaultSettingValues: SettingValues = {
  intakeThreshold: 0.8,
  burnIn: {
    steps: [
      { untilJudged: 300, percent: 25 },
      { untilJudged: 600, percent: 10 },
    ],
    thenPercent: 5,
  },
  queueCapacity: 90,
  kindsBeingEarned: [],
  mixedInPercent: 25,
  goldenSet: [],
  earnedKindsCap: 6,
  precedentCapacity: 20,
  rollingWindowDays: 126,
  runBudgets: { defaultMicroUsd: 50_000, byIdentity: { distiller: 50_000, analyst: 50_000 } },
  callTimeouts: { studentMs: 60_000, teacherMs: 120_000, scoringMs: 20_000 },
  transientRetries: 2,
  watchdogMinutes: 10,
  dailyCapMicroUsd: 20_000_000,
  imageMaxBytes: 3_000_000,
  imageEstimateTokens: 3_300,
  questionRowCap: 50,
  questionsPerDay: 30,
};
