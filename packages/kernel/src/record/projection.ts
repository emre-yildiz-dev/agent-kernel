/**
 * A projection (story 13, AD-2, AD-14): a cache of the record that Record updates in the append transaction and that
 * `rebuild` recomputes from the record. Append and rebuild call the same `apply`, so they share one fold.
 */
import type { Db } from "@kernel/db/Db";
import type { eventOf } from "@kernel/domain/events/index";
import type { EventId, JobId } from "@kernel/domain/ids";
import type { DomainPack } from "@kernel/domain/pack";
import type { WorkingDay } from "@kernel/domain/vocabulary";
import type { DateTime, Effect } from "effect";
import type { Pack } from "../pack.js";
import type { EventRefused, RecordUnavailable } from "./errors.js";

/** Any event of a pack, decoded. */
export type PackEvent<P extends DomainPack = DomainPack> = ReturnType<typeof eventOf<P>>["Type"];

/** One stored event: the row's columns and the decoded event. */
export interface StoredEvent<P extends DomainPack = DomainPack> {
  readonly id: EventId;
  /** Append order. */
  readonly position: number;
  /** The event's `_tag`. */
  readonly type: string;
  readonly jobId: JobId | null;
  readonly executionId: string | null;
  readonly stepName: string | null;
  readonly callId: string | null;
  /** The Calendar's working day at append (AD-15). */
  readonly workingDay: WorkingDay;
  /** Real UTC time at append (AD-15). */
  readonly recordedAt: DateTime.Utc;
  readonly event: PackEvent<P>;
}

/**
 * One projection. `apply` folds one stored event in and ignores the events it does not read; it reads the working day
 * and the position from the stored event, never from the Calendar. Both execute on the caller's fiber, inside Record's
 * transaction: they never fork.
 */
export interface Projection {
  readonly name: string;
  apply(stored: StoredEvent): Effect.Effect<void, EventRefused | RecordUnavailable, Db | Pack>;
  /** Deletes every row of the projection, before a rebuild. */
  readonly clear: Effect.Effect<void, RecordUnavailable, Db>;
}
