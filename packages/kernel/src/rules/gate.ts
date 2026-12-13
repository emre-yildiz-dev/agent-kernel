/**
 * The promotion gate (AD-14, AD-23 rule 8, AD-24; H20; REQ-187 to REQ-191, REQ-383, REQ-388, REQ-400, REQ-401,
 * REQ-469 to REQ-471).
 *
 * For one bundle version and one kind, whether the version passes the gate. Two steps:
 *
 * - {@link gateOrder} fixes the order before any replay runs: the kind's judged pool plus its golden receipts, from the
 *   newest verdict back, without the version's own examples. A golden receipt carries its known answer, which replaces
 *   finance's verdict on the same job (REQ-519). It takes no replay result, so a result that arrives later cannot
 *   change the order.
 * - {@link gate} walks that order over the replay results of the new and the live version. It stops at the first
 *   receipt that lacks either result, so a later arrival can only extend an undecided walk. The population is the
 *   walked receipts whose new replay result is the counted error's issued side. A counted error is a population
 *   member whose verdict is the counted error's judged side.
 *
 * Three answers, each with its counts (architecture 1.5.9):
 *
 * - failed `past-three` as soon as the population holds more than 3 counted errors, at any size ({@link pastThree}),
 *   since no look can then pass;
 * - at the first look met (at most 0 counted errors in 437, 1 in 636, 2 in 810, 3 in 971), passed, unless the new
 *   version has more counted errors than the live version over the receipts walked so far: then failed
 *   `worse-than-live` ({@link worseThanLive}). That comparison decides this kind only;
 * - otherwise not enough evidence.
 *
 * Every stop is final, so a later result never changes a passed or failed answer.
 *
 * The four looks are constants ({@link gateLooks}). A test derives each one through `rules/stats` (AD-24 rule 2); this
 * module does no probability arithmetic (INV-27).
 *
 * Generic: it takes the pack's outcome set and counted error as an argument, which any `DomainPack` satisfies.
 *
 * Pure (INV-14): values in, values out, no service import. An argument outside the domain is a defect and throws a
 * `RangeError`.
 *
 * @module
 */
import type { BundleVersionId, JobId } from "@kernel/domain/ids";
import { assertOutcome, assertOutcomeSet, type OutcomeSet, outcome } from "./outcome.js";

/** The four looks: population size, and the most counted errors that still pass there. Derived in the tests. */
export const gateLooks = [
  { judged: 437, most: 0 },
  { judged: 636, most: 1 },
  { judged: 810, most: 2 },
  { judged: 971, most: 3 },
] as const;

/** A look's population size: 437, 636, 810 or 971. */
export type GateLook = (typeof gateLooks)[number]["judged"];

const lastLook = gateLooks[gateLooks.length - 1] ?? gateLooks[0];

/** One judged receipt of the order: a pool entry or a golden receipt with its verdict. */
export interface GateReceipt<O extends string> {
  readonly jobId: JobId;
  readonly verdict: O;
  /** The working day of the verdict. */
  readonly judgedDay: number;
}

/**
 * One replay result, as `ReplayEnded` carries it. The caller passes the replay results of one promotion only (the
 * `ReplayEnded` events with that promotion's id), never those of `distillation@1`, which also starts `replay@1`: a
 * different result for the same version and job from another caller would make {@link gate} throw.
 */
export interface GateReplay<O extends string> {
  readonly jobId: JobId;
  readonly bundleVersionId: BundleVersionId;
  readonly result: O | "would-pass-up";
}

/** The version under the gate and the live version it is compared with. */
export interface GateVersions {
  readonly version: BundleVersionId;
  readonly liveVersion: BundleVersionId;
}

/** What every answer carries. */
export interface GateTally {
  /** The population size: walked receipts whose new replay result is the counted error's issued side. */
  readonly judged: number;
  /** The new version's counted errors in the population. */
  readonly countedErrors: number;
  /** The live version's counted errors over the walked receipts. */
  readonly liveCountedErrors: number;
  /** The receipts walked, in order. */
  readonly walked: ReadonlyArray<JobId>;
  /** The population, in order. */
  readonly population: ReadonlyArray<JobId>;
}

/** The gate's answer for one version and one kind. */
export type GateAnswer =
  | (GateTally & { readonly _tag: "Passed"; readonly look: GateLook })
  | (GateTally & { readonly _tag: "Failed"; readonly reason: "past-three" | "worse-than-live" })
  | (GateTally & { readonly _tag: "NotEnoughEvidence" });

/** More counted errors than the last look allows (3): no look can pass any more, at any population size. */
export const pastThree = (countedErrors: number): boolean => countedErrors > lastLook.most;

/**
 * "No kind worse than before": the new version has more counted errors than the live version over the same walked
 * receipts. Read only where a look would pass.
 */
export const worseThanLive = (countedErrors: number, liveCountedErrors: number): boolean =>
  countedErrors > liveCountedErrors;

const assertDay = (value: number): void => {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`a judged day must be a non-negative integer, got ${value}`);
  }
};

const assertReceipts = <O extends string>(
  set: OutcomeSet<O>,
  name: string,
  receipts: ReadonlyArray<GateReceipt<O>>,
): void => {
  const seen = new Set<string>();
  for (const receipt of receipts) {
    assertOutcome(set, "a verdict", receipt.verdict);
    assertDay(receipt.judgedDay);
    if (seen.has(receipt.jobId)) throw new RangeError(`${name} holds job ${receipt.jobId} twice`);
    seen.add(receipt.jobId);
  }
};

const byJobId = <O extends string>(a: GateReceipt<O>, b: GateReceipt<O>): number =>
  a.jobId < b.jobId ? -1 : a.jobId > b.jobId ? 1 : 0;

/**
 * The order the gate walks, fixed before any replay: the pool (newest verdict first, as `judgedPool` returns it), then
 * the golden receipts not already in the pool by job id, all stably sorted by judged day, newest first, so on one day
 * the pool keeps its order and golden receipts come after it. The version's examples are left out.
 *
 * A golden receipt's verdict is its KNOWN ANSWER (REQ-519, architecture "Golden receipts in the gate"): a golden entry
 * whose job is in the pool REPLACES that pool entry's verdict in place (its position and judged day are the pool's),
 * so the gate compares the replay with the known answer, never with finance's verdict on it. A golden entry not in
 * the pool (a handed-off golden job, which has no kind and so no pool row) is added with its own judged day.
 *
 * @throws RangeError when the set is malformed, a verdict lies outside it, a judged day is not a non-negative integer,
 * or `pool` or `golden` holds a job twice.
 */
export const gateOrder = <O extends string>(
  set: OutcomeSet<O>,
  pool: ReadonlyArray<GateReceipt<O>>,
  golden: ReadonlyArray<GateReceipt<O>>,
  examples: ReadonlyArray<JobId>,
): ReadonlyArray<GateReceipt<O>> => {
  assertOutcomeSet(set);
  assertReceipts(set, "the pool", pool);
  assertReceipts(set, "the golden receipts", golden);
  const inPool = new Set<string>(pool.map((receipt) => receipt.jobId));
  const known = new Map<string, O>(golden.map((receipt) => [receipt.jobId, receipt.verdict]));
  const pooled = pool.map((receipt) => ({ ...receipt, verdict: known.get(receipt.jobId) ?? receipt.verdict }));
  const extra = golden.filter((receipt) => !inPool.has(receipt.jobId)).sort(byJobId);
  const left = new Set<string>(examples);
  return [...pooled, ...extra]
    .sort((a, b) => b.judgedDay - a.judgedDay)
    .filter((receipt) => !left.has(receipt.jobId))
    .map(({ jobId, verdict, judgedDay }) => ({ jobId, verdict, judgedDay }));
};

const replayKey = (bundleVersionId: string, jobId: string): string => `${bundleVersionId}/${jobId}`;

/** Whether a replay result on a receipt judged `verdict` is the set's counted error. */
const isCountedError = <O extends string>(set: OutcomeSet<O>, result: O | "would-pass-up", verdict: O): boolean => {
  if (result === "would-pass-up") return false;
  const verdictOutcome = outcome(set, result, verdict);
  return verdictOutcome._tag === "Reversed" && verdictOutcome.counted;
};

/**
 * The gate's answer for `versions.version` on one kind, walking `order` over the replay results of the new and the
 * live version until the first receipt that lacks either. After each population member: past three counted errors,
 * failed `past-three`; at a look met, failed `worse-than-live` if the new version is worse than the live one over the
 * receipts walked so far, else passed. A walk that ends without a stop is not enough evidence.
 *
 * @throws RangeError when the set is malformed, a verdict or replay result lies outside it, `order` holds a job twice,
 * or two replay results for one job and version differ.
 */
export const gate = <O extends string>(
  set: OutcomeSet<O>,
  versions: GateVersions,
  order: ReadonlyArray<GateReceipt<O>>,
  replays: ReadonlyArray<GateReplay<O>>,
): GateAnswer => {
  assertOutcomeSet(set);
  assertReceipts(set, "the order", order);

  const results = new Map<string, O | "would-pass-up">();
  for (const replay of replays) {
    if (replay.result !== "would-pass-up") assertOutcome(set, "a replay result", replay.result);
    const key = replayKey(replay.bundleVersionId, replay.jobId);
    const known = results.get(key);
    if (known !== undefined && known !== replay.result) {
      throw new RangeError(
        `job ${replay.jobId} has two replay results for version ${replay.bundleVersionId}: ${known} and ${replay.result}`,
      );
    }
    results.set(key, replay.result);
  }

  const walked: Array<JobId> = [];
  const population: Array<JobId> = [];
  let countedErrors = 0;
  let liveCountedErrors = 0;
  const tally = (): GateTally => ({
    judged: population.length,
    countedErrors,
    liveCountedErrors,
    walked,
    population,
  });

  for (const receipt of order) {
    const result = results.get(replayKey(versions.version, receipt.jobId));
    const liveResult = results.get(replayKey(versions.liveVersion, receipt.jobId));
    if (result === undefined || liveResult === undefined) break;
    walked.push(receipt.jobId);
    if (isCountedError(set, liveResult, receipt.verdict)) liveCountedErrors++;
    if (result !== set.countedError.issued) continue;
    population.push(receipt.jobId);
    if (isCountedError(set, result, receipt.verdict)) countedErrors++;
    if (pastThree(countedErrors)) return { _tag: "Failed", reason: "past-three", ...tally() };
    const look = gateLooks.find((candidate) => candidate.judged === population.length);
    if (look !== undefined && countedErrors <= look.most) {
      return worseThanLive(countedErrors, liveCountedErrors)
        ? { _tag: "Failed", reason: "worse-than-live", ...tally() }
        : { _tag: "Passed", look: look.judged, ...tally() };
    }
  }
  return { _tag: "NotEnoughEvidence", ...tally() };
};
