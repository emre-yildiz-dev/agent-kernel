/**
 * Energy per decision (REQ-149, REQ-150, H6, AD-14).
 *
 * A job's energy is the cost of every metered call with purpose `live` or `shadow` that the job caused, plus its
 * replay share. A working day's replay energy for a kind is divided equally over that day's decisions of that kind;
 * the first `total mod n` decisions in append order get one micro-USD more, so the shares sum exactly to the replay
 * energy. Replay energy that meets no decision of its kind that day is returned as unallocated, never dropped.
 *
 * Every amount carries a trust label (INV-9). A sum takes the least trusted label of its parts, in the order counted,
 * reported, converted, estimated, and lists the price-list versions it was priced from. An empty sum is 0, counted.
 * A call without a provider report (started and never metered, metered without a cost or with `providerReported`
 * false, or failed) is unpriced: it is not estimated, it is left out of the sum and counted beside it in
 * `unpricedCalls` (AD-7).
 *
 * Choices the design leaves open, fixed here:
 * - A job's kind is the first kind a `KindDerived` names for it as of `asOf`; a `KindDerived` without a kind is
 *   skipped, so a later one that names a kind still sets it.
 * - Replay energy of a job with no kind is always unallocated; a decision with no kind gets no share.
 * - An unpriced replay call has no day to fall on; it is counted in `unpricedReplayCalls`.
 * - A failed call is recognised by its missing cost: `ModelCallFailed` carries none, so it is not read. A call
 *   metered with a cost counts that cost even if a failure was also recorded for it.
 * - Distillation energy and question cost are not part of energy (REQ-285, REQ-320): calls with purpose `question`
 *   and calls whose subject is not a job are ignored.
 *
 * Pure (INV-14): record rows and an `asOf` working day in, values out. Rows are in append order; a row whose working
 * day is after `asOf` is ignored.
 *
 * @module
 */
import type { CallId, JobId, PriceListVersionId } from "@kernel/domain/ids";
import type { LabelledCount, Money, MoneyBasis, TrustLabel } from "@kernel/domain/numbers";
import type { Kind, Purpose } from "@kernel/domain/vocabulary";

/** One row of the record: its working day (a column, not in the payload) and its event. */
export interface RecordRow {
  readonly workingDay: number;
  readonly event: { readonly _tag: string };
}

/**
 * An amount of energy in integer micro-USD, with its trust label, the price lists it was priced from, and its basis
 * when not all of it was billed (story 63, REQ-592): absent is all billed.
 */
export interface LabelledEnergy {
  readonly microUsd: number;
  readonly label: TrustLabel;
  readonly priceListVersionIds: ReadonlyArray<PriceListVersionId>;
  readonly basis?: MoneyBasis;
}

/** One job's energy: its live and shadow calls, its replay share, their total and its calls without a cost. */
export interface JobEnergy {
  readonly jobId: JobId;
  readonly live: LabelledEnergy;
  readonly shadow: LabelledEnergy;
  readonly replayShare: LabelledEnergy;
  readonly total: LabelledEnergy;
  /** Live and shadow calls without a provider report, counted by the kernel. */
  readonly unpricedCalls: LabelledCount;
}

/** Replay energy of one working day and kind that no decision of that kind took that day. */
export interface UnallocatedReplay {
  readonly workingDay: number;
  readonly kind?: Kind;
  readonly energy: LabelledEnergy;
}

export interface EnergyOfJobs {
  readonly jobs: ReadonlyMap<JobId, JobEnergy>;
  readonly unallocatedReplay: ReadonlyArray<UnallocatedReplay>;
  /** Replay calls on a job without a provider report: never metered, metered without a cost or a report, or failed. */
  readonly unpricedReplayCalls: LabelledCount;
}

// ── Labels ───────────────────────────────────────────────────────────

/** Trust order: a higher rank is less trusted. */
const rank: Readonly<Record<TrustLabel, number>> = { counted: 0, reported: 1, converted: 2, estimated: 3 };

const leastTrusted = (a: TrustLabel, b: TrustLabel): TrustLabel => (rank[b] > rank[a] ? b : a);

/** The empty sum: 0, counted, priced from no list. */
export const noEnergy: LabelledEnergy = { microUsd: 0, label: "counted", priceListVersionIds: [] };

/**
 * The basis of a sum of two priced amounts (story 63, condition 1): billed and billed is billed (absent); list-price
 * equivalent and list-price equivalent is list-price equivalent; any other mix includes list-price equivalent.
 */
export const combineBasis = (a: MoneyBasis | undefined, b: MoneyBasis | undefined): MoneyBasis | undefined =>
  a === undefined && b === undefined
    ? undefined
    : a === "list-price equivalent" && b === "list-price equivalent"
      ? "list-price equivalent"
      : "includes list-price equivalent";

/**
 * Adds amounts: the micro-USD add, the least trusted label wins, the price lists are joined without repeats, and the
 * bases combine (`combineBasis`). A part priced from no list (the empty sum) is neutral to the basis.
 */
export const addEnergy = (...parts: ReadonlyArray<LabelledEnergy>): LabelledEnergy => {
  let microUsd = 0;
  let label: TrustLabel = "counted";
  const ids: Array<PriceListVersionId> = [];
  let priced = false;
  let basis: MoneyBasis | undefined;
  for (const part of parts) {
    microUsd += part.microUsd;
    label = leastTrusted(label, part.label);
    for (const id of part.priceListVersionIds) {
      if (!ids.includes(id)) ids.push(id);
    }
    if (part.priceListVersionIds.length > 0) {
      basis = priced ? combineBasis(basis, part.basis) : part.basis;
      priced = true;
    }
  }
  return { microUsd, label, priceListVersionIds: ids, ...(basis === undefined ? {} : { basis }) };
};

const counted = (value: number): LabelledCount => ({ value, label: "counted" });

/** Money as energy: its amount, label and price list, and its basis when it has one. */
export const fromMoney = (money: Money): LabelledEnergy => ({
  microUsd: money.microUsd,
  label: money.label,
  priceListVersionIds: [money.priceListVersionId],
  ...(money.basis === undefined ? {} : { basis: money.basis }),
});

/** A priced sum as `Money` naming its first price list, with its basis; undefined when it names no list. */
export const moneyOfEnergy = (energy: LabelledEnergy): Money | undefined => {
  const [first] = energy.priceListVersionIds;
  if (first === undefined) return undefined;
  return {
    microUsd: energy.microUsd,
    label: energy.label,
    priceListVersionId: first,
    ...(energy.basis === undefined ? {} : { basis: energy.basis }),
  };
};

// ── The events read, narrowed by tag ─────────────────────────────────

interface CallStarted {
  readonly _tag: "ModelCallStarted";
  readonly callId: CallId;
  readonly subject: { readonly _tag: string; readonly jobId?: JobId };
  readonly purpose: Purpose;
}

interface CallMetered {
  readonly _tag: "ModelCallMetered";
  readonly callId: CallId;
  readonly cost?: Money;
  readonly providerReported: boolean;
}

interface KindOfJob {
  readonly _tag: "KindDerived";
  readonly jobId: JobId;
  readonly kind?: Kind;
}

/** `DecisionIssued` as every domain pack builds it; only the job is read. */
interface Decision {
  readonly _tag: "DecisionIssued";
  readonly jobId: JobId;
}

const isStarted = (event: { readonly _tag: string }): event is CallStarted => event._tag === "ModelCallStarted";
const isMetered = (event: { readonly _tag: string }): event is CallMetered => event._tag === "ModelCallMetered";
const isKindDerived = (event: { readonly _tag: string }): event is KindOfJob => event._tag === "KindDerived";
const isDecision = (event: { readonly _tag: string }): event is Decision => event._tag === "DecisionIssued";

// ── The fold ─────────────────────────────────────────────────────────

interface Direct {
  live: LabelledEnergy;
  shadow: LabelledEnergy;
  unpricedCalls: number;
}

interface ReplayGroup {
  readonly workingDay: number;
  readonly kind: Kind | undefined;
  energy: LabelledEnergy;
  readonly decisions: Array<JobId>;
}

const groupKey = (workingDay: number, kind: Kind | undefined): string =>
  kind === undefined ? `${workingDay}` : `${workingDay}:${kind}`;

/**
 * Folds the record into each job's energy as of `asOf`. A job appears when it caused a live or shadow call or got a
 * decision. Replay energy that met no decision of its kind on its day is returned in `unallocatedReplay`, in the append
 * order of the first replay call that fell on it. An `asOf` that is not an integer is a defect and throws a `RangeError`.
 */
export const energyOfJobs = (rows: ReadonlyArray<RecordRow>, asOf: number): EnergyOfJobs => {
  if (!Number.isSafeInteger(asOf)) {
    throw new RangeError(`asOf must be an integer working day, got ${asOf}`);
  }
  const started: Array<CallStarted> = [];
  const metered = new Map<
    CallId,
    { readonly workingDay: number; readonly cost: Money | undefined; readonly providerReported: boolean }
  >();
  const kinds = new Map<JobId, Kind>();
  const decisions: Array<{ readonly workingDay: number; readonly jobId: JobId }> = [];

  for (const row of rows) {
    if (row.workingDay > asOf) continue;
    const event = row.event;
    if (isStarted(event)) started.push(event);
    else if (isMetered(event))
      metered.set(event.callId, {
        workingDay: row.workingDay,
        cost: event.cost,
        providerReported: event.providerReported,
      });
    else if (isKindDerived(event)) {
      if (event.kind !== undefined && !kinds.has(event.jobId)) kinds.set(event.jobId, event.kind);
    } else if (isDecision(event)) decisions.push({ workingDay: row.workingDay, jobId: event.jobId });
  }

  const direct = new Map<JobId, Direct>();
  const directOf = (jobId: JobId): Direct => {
    let entry = direct.get(jobId);
    if (entry === undefined) {
      entry = { live: noEnergy, shadow: noEnergy, unpricedCalls: 0 };
      direct.set(jobId, entry);
    }
    return entry;
  };

  const groups = new Map<string, ReplayGroup>();
  let unpricedReplayCalls = 0;

  for (const call of started) {
    if (call.subject._tag !== "Job" || call.subject.jobId === undefined) continue;
    const jobId = call.subject.jobId;
    const meter = metered.get(call.callId);
    // A call without a provider report is unpriced, even when a cost was computed for it.
    const cost = meter?.providerReported === true ? meter.cost : undefined;
    if (call.purpose === "live" || call.purpose === "shadow") {
      const entry = directOf(jobId);
      if (cost === undefined) entry.unpricedCalls += 1;
      else if (call.purpose === "live") entry.live = addEnergy(entry.live, fromMoney(cost));
      else entry.shadow = addEnergy(entry.shadow, fromMoney(cost));
    } else if (call.purpose === "replay") {
      if (meter === undefined || cost === undefined) {
        unpricedReplayCalls += 1;
        continue;
      }
      const kind = kinds.get(jobId);
      const key = groupKey(meter.workingDay, kind);
      const group = groups.get(key);
      if (group === undefined) {
        groups.set(key, { workingDay: meter.workingDay, kind, energy: fromMoney(cost), decisions: [] });
      } else group.energy = addEnergy(group.energy, fromMoney(cost));
    }
  }

  const shares = new Map<JobId, LabelledEnergy>();
  for (const decision of decisions) {
    if (!shares.has(decision.jobId)) shares.set(decision.jobId, noEnergy);
    const kind = kinds.get(decision.jobId);
    if (kind === undefined) continue;
    groups.get(groupKey(decision.workingDay, kind))?.decisions.push(decision.jobId);
  }

  const unallocatedReplay: Array<UnallocatedReplay> = [];
  for (const group of groups.values()) {
    const n = group.decisions.length;
    if (group.kind === undefined || n === 0) {
      unallocatedReplay.push(
        group.kind === undefined
          ? { workingDay: group.workingDay, energy: group.energy }
          : { workingDay: group.workingDay, kind: group.kind, energy: group.energy },
      );
      continue;
    }
    const each = Math.floor(group.energy.microUsd / n);
    const remainder = group.energy.microUsd % n;
    group.decisions.forEach((jobId, index) => {
      const share: LabelledEnergy = { ...group.energy, microUsd: each + (index < remainder ? 1 : 0) };
      shares.set(jobId, addEnergy(shares.get(jobId) ?? noEnergy, share));
    });
  }

  const jobs = new Map<JobId, JobEnergy>();
  const jobIds = new Set<JobId>([...direct.keys(), ...shares.keys()]);
  for (const jobId of jobIds) {
    const own = direct.get(jobId);
    const live = own?.live ?? noEnergy;
    const shadow = own?.shadow ?? noEnergy;
    const replayShare = shares.get(jobId) ?? noEnergy;
    jobs.set(jobId, {
      jobId,
      live,
      shadow,
      replayShare,
      total: addEnergy(live, shadow, replayShare),
      unpricedCalls: counted(own?.unpricedCalls ?? 0),
    });
  }

  return { jobs, unallocatedReplay, unpricedReplayCalls: counted(unpricedReplayCalls) };
};

/** One job's energy as of `asOf`. A job the record does not show has none: 0, counted. */
export const energy = (rows: ReadonlyArray<RecordRow>, jobId: JobId, asOf: number): JobEnergy =>
  energyOfJobs(rows, asOf).jobs.get(jobId) ?? {
    jobId,
    live: noEnergy,
    shadow: noEnergy,
    replayShare: noEnergy,
    total: noEnergy,
    unpricedCalls: counted(0),
  };
