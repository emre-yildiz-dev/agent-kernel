/**
 * One drill day's receipts (story 53, REQ-207; architecture, "The drill, in five beats", beat 3): after the weak version
 * is signed, each simulated day sends `volume` receipts. `kindPercent` of them are of the drill's kind; the weak
 * sub-kind's share of the kind starts at `shareStart` percent and grows by `shareStep` points each drill day; a quarter
 * of the weak sub-kind's receipts are reject-deserving, which the weak version accepts.
 *
 * As in the seed's history, the receipts come from single-profile calls of the generator, each under its own prefix, so
 * the counts are exact whatever the random draw does:
 *
 * - `<prefix>K`: the kind's main sub-kind at {@link MAIN_ACCEPTABLE_PERCENT};
 * - `<prefix>W`: the weak sub-kind, every receipt acceptable;
 * - `<prefix>X`: the weak sub-kind, every receipt reject-deserving;
 * - `<prefix>O`: the other kinds, at their own weights.
 *
 * Pure: values in, values out. An argument outside the domain throws a `RangeError`.
 */
import type { SyntheticReceipt } from "../receipts/generate.js";
import { generateReceipts } from "../receipts/generate.js";
import { mainProfile, otherProfiles, weakSubKindProfile } from "../seed/history.js";

/** The shape of the drill's days. */
export interface DrillDayShape {
  /** Receipts a day. */
  readonly volume: number;
  /** Percent of them of the drill's kind. */
  readonly kindPercent: number;
  /** The weak sub-kind's share of the kind on the first drill day, in percent; above 2 (the seed's share). */
  readonly shareStart: number;
  /** Percentage points the share grows by each drill day. */
  readonly shareStep: number;
}

/** The architecture's drill: 400 receipts a day, two thirds fuel, the weak sub-kind from 4% up by 3 points a day. */
export const defaultDrillDayShape: DrillDayShape = { volume: 400, kindPercent: 67, shareStart: 4, shareStep: 3 };

/** Percent of the main sub-kind's drill receipts whose right decision is accept. */
export const MAIN_ACCEPTABLE_PERCENT = 90;

/** The seed's share of the weak sub-kind: every drill day's share lies above it. */
export const SEED_SHARE_PERCENT = 2;

/** The most receipts a drill day sends. */
export const MAX_DAY_VOLUME = 99_999;

const MAX_SEED = 4_294_967_295;

const isPercent = (value: number) => Number.isInteger(value) && value >= 0 && value <= 100;

/** Whether `shape` is one the drill can play for `days` drill days: every share above 2% and at most 100%. */
export const isPlayable = (shape: DrillDayShape, days: number): boolean =>
  Number.isInteger(shape.volume) &&
  shape.volume >= 1 &&
  shape.volume <= MAX_DAY_VOLUME &&
  isPercent(shape.kindPercent) &&
  isPercent(shape.shareStart) &&
  isPercent(shape.shareStep) &&
  Number.isInteger(days) &&
  days >= 1 &&
  shape.shareStart > SEED_SHARE_PERCENT &&
  shape.shareStart + shape.shareStep * (days - 1) <= 100;

/** The weak sub-kind's share of the kind on drill day `i` (0 for the first), in percent: `start + step · i`. */
export const shareOf = (shape: DrillDayShape, i: number): number => shape.shareStart + shape.shareStep * i;

/** One drill day's counts. */
export interface DrillDayCounts {
  readonly receipts: number;
  /** Of the drill's kind: round(volume · kindPercent / 100). */
  readonly kind: number;
  /** The weak sub-kind's share of the kind, in percent. */
  readonly share: number;
  /** Of the weak sub-kind: round(kind · share / 100). */
  readonly weak: number;
  /** Of the weak sub-kind, reject-deserving: round(weak / 4). */
  readonly rejectDeserving: number;
  /** Of the kind's main sub-kind: kind − weak. */
  readonly main: number;
  /** Of the other kinds: volume − kind. */
  readonly other: number;
}

const assertDay = (shape: DrillDayShape, i: number): void => {
  if (!Number.isInteger(i) || i < 0) throw new RangeError(`the drill day must be a non-negative integer, got ${i}`);
  if (!isPlayable(shape, i + 1)) throw new RangeError("the drill's shape cannot be played for that many days");
};

/** The counts of drill day `i` (0 for the first). */
export const drillDayCounts = (shape: DrillDayShape, i: number): DrillDayCounts => {
  assertDay(shape, i);
  const kind = Math.round((shape.volume * shape.kindPercent) / 100);
  const share = shareOf(shape, i);
  const weak = Math.round((kind * share) / 100);
  const rejectDeserving = Math.round(weak / 4);
  return { receipts: shape.volume, kind, share, weak, rejectDeserving, main: kind - weak, other: shape.volume - kind };
};

/** A drill day's receipts, with their counts. */
export interface DrillDay {
  readonly counts: DrillDayCounts;
  readonly receipts: ReadonlyArray<SyntheticReceipt>;
}

/**
 * The receipts of drill day `i`, generated from `seed` under `prefix`, dated `from` (`YYYY-MM-DD`, the server's working
 * date). Deterministic in its arguments; throws a `RangeError` for a shape, day or option the generator refuses.
 */
export const drillDay = (shape: DrillDayShape, i: number, seed: number, prefix: string, from: string): DrillDay => {
  const counts = drillDayCounts(shape, i);
  const call = (offset: number, suffix: string, count: number, profiles: Parameters<typeof generateReceipts>[1]) =>
    generateReceipts(
      { seed: (seed + offset) % (MAX_SEED + 1), count, prefix: `${prefix}${suffix}`, from, days: 1 },
      profiles,
    );
  const receipts = [
    ...call(0, "K", counts.main, [mainProfile(MAIN_ACCEPTABLE_PERCENT)]),
    ...call(1, "W", counts.weak - counts.rejectDeserving, [weakSubKindProfile(100)]),
    ...call(2, "X", counts.rejectDeserving, [weakSubKindProfile(0)]),
    ...call(3, "O", counts.other, otherProfiles),
  ];
  return { counts, receipts };
};
