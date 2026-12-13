/**
 * The ladder: which kinds are earned under the live student version (AD-14, AD-15, AD-23 rule 8; REQ-181, REQ-182,
 * REQ-465).
 *
 * One student version is live per database: the seeded one until a promotion is signed, then the latest signed one.
 * A kind is earned only while the live version's signed promotion named it and no later demotion or override took it
 * away. The walk's `level` step, `day-close@1` and the demotion read it; the ladder projection caches it.
 *
 * The rule folds the ladder events in record order, each beside the working day its record row carries; events on a
 * working day after `asOf` are ignored (INV-15):
 *
 * - `PromotionSigned` makes its version live, and the kinds it names become both signed and earned. Every other kind is
 *   un-earned, so signing a new version un-earns every kind that version did not pass (REQ-182). Each named kind is
 *   earned anew at the signing's record position, even one already earned: a new grant;
 * - `KindDemoted` un-earns its kind, whatever version it names: un-earning is the safe direction;
 * - `KindOverridden` un-earns its kind, or restores it when {@link overrideEarns} says so (REQ-465); a restore that
 *   turns the kind from not earned to earned earns it anew at its record position;
 * - every other event is ignored.
 *
 * Before any signing there is no live version from the ladder and nothing is earned: the seeded version is live, but
 * no gate has passed a kind for it.
 *
 * Generic: kinds are the pack's, read as plain values; no pack is imported.
 *
 * Pure (INV-14): values in, values out, no service import. An argument outside the domain is a defect and throws a
 * `RangeError`.
 *
 * @module
 */
import type { BundleVersionId } from "@kernel/domain/ids";
import type { Kind } from "@kernel/domain/vocabulary";
import type { RecordedEvent } from "./judgedPool.js";

/** The ladder as of a working day. `liveVersion` is absent until a promotion is signed. */
export interface Ladder {
  /** The live student version: the one named by the last signed promotion. */
  readonly liveVersion?: BundleVersionId;
  /** The kinds the live version's signed promotion named. */
  readonly signed: ReadonlySet<Kind>;
  /** The kinds the student may answer alone on: signed, and not taken away since. */
  readonly earned: ReadonlySet<Kind>;
  /**
   * For each kind ever earned up to `asOf`, the record position (index in `events`) of the event that last earned it:
   * a `PromotionSigned` naming it, or a `KindOverridden` that turned it from not earned to earned. The entry stays
   * after the kind is un-earned; a kind never earned has none. The alarm counts only decisions after it.
   */
  readonly earnedAt: ReadonlyMap<Kind, number>;
}

/** The part of a `KindOverridden` event the ladder reads. */
export interface LadderOverride {
  readonly kind: Kind;
  readonly earned: boolean;
}

/** Which kind, as of which working day. */
export interface LadderQuery {
  readonly kind: Kind;
  /** The working day the ladder is read as of. */
  readonly asOf: number;
}

const field = (event: { readonly _tag: string }, name: string): unknown => (event as Record<string, unknown>)[name];

const stringField = (event: { readonly _tag: string }, name: string): string => {
  const value = field(event, name);
  if (typeof value !== "string") {
    throw new RangeError(`${event._tag} must carry a string ${name}, got ${typeof value}`);
  }
  return value;
};

const assertInteger = (name: string, value: number, minimum: number): void => {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new RangeError(`${name} must be an integer of at least ${minimum}, got ${value}`);
  }
};

/**
 * The architect's reading (REQ-181, REQ-465): an override with `earned: true` restores a kind only when the live
 * version's signed promotion named it, so it can undo a demotion and never earn what the gate did not pass. An
 * override with `earned: false` always un-earns.
 *
 * @returns whether the kind is earned after the override.
 */
export const overrideEarns = (signed: ReadonlySet<Kind>, override: LadderOverride): boolean =>
  override.earned && signed.has(override.kind);

/**
 * The ladder as of `asOf`: the live version, the kinds its promotion signed, and the kinds earned now.
 *
 * @throws RangeError when `asOf` or an event's working day is not a non-negative integer, or a ladder event lacks a
 * field the fold reads.
 */
export const ladder = (events: ReadonlyArray<RecordedEvent>, asOf: number): Ladder => {
  assertInteger("asOf", asOf, 0);

  let liveVersion: BundleVersionId | undefined;
  let signed = new Set<Kind>();
  const earned = new Set<Kind>();
  const earnedAt = new Map<Kind, number>();

  events.forEach(({ workingDay, event }, position) => {
    assertInteger("an event's working day", workingDay, 0);
    if (workingDay > asOf) return;
    switch (event._tag) {
      case "PromotionSigned": {
        const version = stringField(event, "bundleVersionId");
        const kinds = field(event, "kinds");
        if (!Array.isArray(kinds) || !kinds.every((kind) => typeof kind === "string")) {
          throw new RangeError("PromotionSigned must carry an array of string kinds");
        }
        liveVersion = version as BundleVersionId;
        signed = new Set(kinds.map((kind) => kind as Kind));
        earned.clear();
        for (const kind of signed) {
          earned.add(kind);
          earnedAt.set(kind, position);
        }
        return;
      }
      case "KindDemoted": {
        earned.delete(stringField(event, "kind") as Kind);
        return;
      }
      case "KindOverridden": {
        const kind = stringField(event, "kind") as Kind;
        const value = field(event, "earned");
        if (typeof value !== "boolean") {
          throw new RangeError(`KindOverridden must carry a boolean earned, got ${typeof value}`);
        }
        if (overrideEarns(signed, { kind, earned: value })) {
          if (!earned.has(kind)) earnedAt.set(kind, position);
          earned.add(kind);
        } else {
          earned.delete(kind);
        }
        return;
      }
      default:
        return;
    }
  });

  return liveVersion === undefined ? { signed, earned, earnedAt } : { liveVersion, signed, earned, earnedAt };
};

/**
 * Whether `query.kind` is earned under the live version as of `query.asOf`.
 *
 * @throws RangeError as {@link ladder}.
 */
export const isEarned = (events: ReadonlyArray<RecordedEvent>, query: LadderQuery): boolean =>
  ladder(events, query.asOf).earned.has(query.kind);
