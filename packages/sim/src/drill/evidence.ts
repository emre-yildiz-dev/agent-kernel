/**
 * The drill's evidence (story 53, REQ-206, REQ-208, REQ-291, REQ-292; architecture, "The drill, in five beats", beat
 * 5): what the drill reads back from the exports, and the lines it prints. Every figure comes from an export the server
 * sent; nothing here counts an alarm of its own.
 *
 * - `awaitingPromotion`: the promotion the drill signs, from the evals export.
 * - `demotionOf`: the working day whose close demoted the drill's kind, from the drill export.
 * - `energyBeforeAfter`: the mean energy per decision over the days before the signing day and over the days after it
 *   up to the demotion, from the drill export.
 * - `overturnedOf`: whether every overturned job's trace names the weak version.
 * - `loosenedCount`: the ONE definition of a settings change that loosens a check, from the settings log.
 *
 * Pure: values in, values out.
 */
import type { BundleVersionId, JobId, PromotionId } from "@kernel/domain/ids";
import type { DrillExport, DrillRow } from "@kernel/domain/messages/out/exports/drill";
import type { EvalsExport, PromotionListing } from "@kernel/domain/messages/out/exports/evals";
import type { SettingsLogExport } from "@kernel/domain/messages/out/exports/settingsLog";
import { DRILL_KIND } from "../seed/history.js";

/** The latest promotion awaiting a signature, if any. */
export const awaitingPromotion = (evals: EvalsExport): PromotionListing | undefined =>
  evals.promotions.filter((promotion) => promotion.state === "awaiting-signature").at(-1);

/** The state of the promotion `promotionId` in `evals`, if listed. */
export const promotionStateOf = (evals: EvalsExport, promotionId: PromotionId): PromotionListing["state"] | undefined =>
  evals.promotions.find((promotion) => promotion.promotionId === promotionId)?.state;

/** The drill's kind's demotion: the working day of the first drill-export row whose `demoted` names it. */
export const demotionOf = (drill: DrillExport, fromDay: number): { readonly workingDay: number } | undefined => {
  // An earlier grant's demotion (before the signing day) is not this drill's.
  const row = drill.rows.find((candidate) => candidate.workingDay >= fromDay && candidate.demoted.includes(DRILL_KIND));
  return row === undefined ? undefined : { workingDay: row.workingDay };
};

/** The version the evals history names for the drill kind's demotion on `day`, else `fallback`. */
export const demotedVersionOf = (evals: EvalsExport, day: number, fallback: BundleVersionId): BundleVersionId => {
  const changes = (evals.history ?? []).filter((change) => change.change === "demoted" && change.kind === DRILL_KIND);
  const named = changes.find((change) => change.workingDay === day) ?? changes.at(-1);
  return named?.bundleVersionId ?? fallback;
};

/** The row of `day` in the drill export, if any. */
export const drillRowOf = (drill: DrillExport, day: number): DrillRow | undefined =>
  drill.rows.find((row) => row.workingDay === day);

const meanOf = (values: ReadonlyArray<number>): number | undefined =>
  values.length === 0 ? undefined : Math.round(values.reduce((sum, value) => sum + value, 0) / values.length);

/** The mean energy per decision, in µUSD: before (days < `signDay`) and after (`signDay` < day ≤ `endDay`). */
export interface EnergyBeforeAfter {
  readonly before: number | undefined;
  readonly after: number | undefined;
}

/**
 * The mean, rounded, of the drill export's per-day energy per decision over the days before the signing day, and over
 * the days after it up to `endDay` (the demotion's day). A side without a day that has energy is undefined.
 */
export const energyBeforeAfter = (
  rows: ReadonlyArray<DrillRow>,
  signDay: number,
  endDay: number,
): EnergyBeforeAfter => {
  const energyOf = (keep: (day: number) => boolean) =>
    rows.flatMap((row) =>
      keep(row.workingDay) && row.energyPerDecision !== undefined ? [row.energyPerDecision.microUsd] : [],
    );
  return {
    before: meanOf(energyOf((day) => day < signDay)),
    after: meanOf(energyOf((day) => day > signDay && day <= endDay)),
  };
};

/** The part of a trace export the drill reads. */
export interface TraceRead {
  readonly jobId: JobId;
  readonly entries: ReadonlyArray<{ readonly event: string }>;
  readonly summary?: { readonly bundleVersionId?: BundleVersionId | undefined } | undefined;
}

/** What the traces of the candidate jobs show. */
export type Overturned =
  | { readonly _tag: "None" }
  | { readonly _tag: "AnotherVersion"; readonly jobId: JobId }
  | { readonly _tag: "Weak"; readonly jobId: JobId; readonly count: number };

/**
 * Of `traces`, the overturned ones (with a `DecisionReversed` entry): every one must name `weak` as the version that
 * decided (`summary.bundleVersionId`). `AnotherVersion` names the first that does not; `None` when none was overturned.
 */
export const overturnedOf = (traces: ReadonlyArray<TraceRead>, weak: BundleVersionId): Overturned => {
  const overturned = traces.filter((trace) => trace.entries.some((entry) => entry.event === "DecisionReversed"));
  const other = overturned.find((trace) => trace.summary?.bundleVersionId !== weak);
  if (other !== undefined) return { _tag: "AnotherVersion", jobId: other.jobId };
  const [first] = overturned;
  return first === undefined ? { _tag: "None" } : { _tag: "Weak", jobId: first.jobId, count: overturned.length };
};

/**
 * The settings changes that loosen a check: the ONE definition the drill uses. A change that loosens a check needs a
 * second operator (H23), so it is one not applied at once (`state` other than `applied`, a proposal never confirmed
 * included) or one with a `confirmer`.
 */
export const loosenedCount = (log: SettingsLogExport): number =>
  log.changes.filter((change) => change.state !== "applied" || change.confirmer !== undefined).length;

const orNa = (value: number | undefined): string => (value === undefined ? "n/a" : String(value));

/** `drill signed <promotionId> version <v>`. */
export const signedLine = (promotionId: string, version: string): string =>
  `drill signed ${promotionId} version ${version}`;

/** One drill day's figures, as its line prints them. */
export interface DayLineFigures {
  readonly day: number;
  readonly receipts: number;
  readonly share: number;
  readonly rejectDeserving: number;
  readonly drawn: number;
  readonly verdicts: number;
  readonly closeAttempt: number | undefined;
}

/** `drill day <d> receipts <n> sub-kind <s>% reject-deserving <r> drawn <x> verdicts <m> close-attempt <a>`. */
export const dayLine = (f: DayLineFigures): string =>
  `drill day ${f.day} receipts ${f.receipts} sub-kind ${f.share}% reject-deserving ${f.rejectDeserving} drawn ${f.drawn} verdicts ${f.verdicts} close-attempt ${orNa(f.closeAttempt)}`;

/** `drill energy per decision before <a> after <b>`, in µUSD; `n/a` for a side without energy. */
export const energyLine = (energy: EnergyBeforeAfter): string =>
  `drill energy per decision before ${orNa(energy.before)} after ${orNa(energy.after)}`;

/** `drill gate look <n> wrong <m>`. */
export const gateLine = (look: number, wrong: number): string => `drill gate look ${look} wrong ${wrong}`;

/** `drill demoted <kind> on working day <d> version <v>`. */
export const demotedLine = (day: number, version: string): string =>
  `drill demoted ${DRILL_KIND} on working day ${day} version ${version}`;

/** `drill overturned <jobId> decided by version <v>`. */
export const overturnedLine = (jobId: string, version: string): string =>
  `drill overturned ${jobId} decided by version ${version}`;

/** `drill settings changes that loosen a check <n>`. */
export const looseningLine = (n: number): string => `drill settings changes that loosen a check ${n}`;
