/**
 * The choices `promotion@1` makes that the architecture leaves to the PoC (story 50; confirmed by the orchestrator,
 * 2026-12-13), each ONE named constant or function, so a reader finds every one in this file:
 *
 * - {@link promotionTuning}: the batch size, the poll interval and the poll limit;
 * - {@link gateKinds}: the kinds under the gate (the kinds of the pool and of the golden set; `promotion@1` then keeps
 *   those whose order is not empty);
 * - {@link capRefuses}: the cap on earned kinds;
 * - {@link goldenEntriesOf}: a golden receipt's judged day, and which golden receipts enter a kind's order;
 * - {@link goldenAnswersOf}: the golden set's entries with their known answers, read with story 72's
 *   `goldenSetOf(pack)`.
 *
 * Pure: values in, values out.
 */
import type { JobId } from "@kernel/domain/ids";
import type { DomainPack } from "@kernel/domain/pack";
import type { Kind } from "@kernel/domain/vocabulary";
import { type Duration, Option, Schema } from "effect";
import type { GateReceipt } from "../../rules/gate.js";
import { goldenSetOf } from "../../settings/SettingValues.js";

/** How `promotion@1` batches its replays and polls for their results. */
export interface PromotionTuning {
  /** Receipts per kind in one batch. */
  readonly batchSize: number;
  /** The durable sleep between two checks of a batch's results. */
  readonly pollEvery: Duration.Input;
  /** Checks of one batch before its missing results count as missing. */
  readonly pollLimit: number;
}

/**
 * The defaults. Batch 100: story 35 (throughput) has not measured yet; 100 puts the first look (437) in batch 5 and
 * keeps one batch's starts well under a minute at engine speed. Poll every 30 s (an in-memory sleep, at or under 60 s),
 * 20 times: a batch whose results are still missing after 10 minutes stops its kind as not enough evidence.
 */
export const promotionTuning: PromotionTuning = { batchSize: 100, pollEvery: "30 seconds", pollLimit: 20 };

/** The kinds under the gate: every kind of the judged pool or of the golden set, each once, sorted. */
export const gateKinds = (poolKinds: ReadonlyArray<Kind>, goldenKinds: ReadonlyArray<Kind>): ReadonlyArray<Kind> =>
  [...new Set([...poolKinds, ...goldenKinds])].sort();

/** The cap on earned kinds refuses a promotion whose passed kinds are more than the cap (signing earns exactly them). */
export const capRefuses = (passed: number, cap: number): boolean => passed > cap;

/** One entry of the golden set with its known answer. */
export interface GoldenEntry<O extends string = string> {
  readonly jobId: JobId;
  readonly kind: Kind;
  readonly answer: O;
}

/**
 * The golden set's entries with their known answers, each decoded with story 72's `goldenSetOf(pack)`, so every
 * answer is one of the pack's outcomes. An entry that fails is left out: the gate never compares a golden receipt with
 * anything but its known answer. (Settings decodes the setting with the same Schema, so none fails there.)
 */
export const goldenAnswersOf = (pack: DomainPack, goldenSet: ReadonlyArray<unknown>): ReadonlyArray<GoldenEntry> => {
  const decode = Schema.decodeUnknownOption(
    goldenSetOf(pack).value as unknown as Schema.ConstraintDecoder<GoldenEntry>,
  );
  return goldenSet.flatMap((entry) => Option.toArray(decode(entry)));
};

/** What the record says of the golden jobs, as of the promotion's request. */
export interface GoldenFacts {
  /** The judged day of a golden job's judged-pool row, whatever kind the row holds. */
  readonly pooledDay: ReadonlyMap<string, number>;
  /** The working day of a golden job's outcome event (`DecisionIssued`, `HandedOff`). */
  readonly outcomeDay: ReadonlyMap<string, number>;
}

/** The rolling window: working days in (asOf − windowDays, asOf]. */
export interface GateWindow {
  readonly asOf: number;
  readonly windowDays: number;
}

/**
 * The golden receipts of `kind`, each with its known answer as its verdict and its judged day: the day of its pool row
 * when it is pooled (in this kind's pool or, misassigned, another's), else the working day of its outcome (a handed-off
 * golden job has no kind, so no pool row). One with neither, or whose day lies outside the window, is left out.
 */
export const goldenEntriesOf = <O extends string>(
  golden: ReadonlyArray<GoldenEntry<O>>,
  kind: Kind,
  facts: GoldenFacts,
  window: GateWindow,
): ReadonlyArray<GateReceipt<O>> =>
  golden.flatMap((entry) => {
    if (entry.kind !== kind) return [];
    const judgedDay = facts.pooledDay.get(entry.jobId) ?? facts.outcomeDay.get(entry.jobId);
    if (judgedDay === undefined) return [];
    if (judgedDay <= window.asOf - window.windowDays || judgedDay > window.asOf) return [];
    return [{ jobId: entry.jobId, verdict: entry.answer, judgedDay }];
  });
