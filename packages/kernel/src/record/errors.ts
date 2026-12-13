/**
 * Record's errors (story 13, AD-18): field-free tags, so no event content, SQL or driver text leaves Record. `narrow`
 * is Record's one narrowing point to the database.
 */
import { Cause, Effect, Schema } from "effect";

/** The pack's Schema refused the event, or the event's item names no stored image. Nothing was stored. */
export class EventRefused extends Schema.TaggedError<EventRefused>()("EventRefused", {}) {}

/**
 * The job already holds an outcome (`DecisionIssued` or `HandedOff`), so a second one was refused (story 92, AD-4).
 * Nothing was stored. The first outcome to commit wins; the caller that lost treats the job as done.
 */
export class OutcomeExists extends Schema.TaggedError<OutcomeExists>()("OutcomeExists", {}) {}

/** The database failed, or a stored row did not decode. Nothing of the failed call was stored. */
export class RecordUnavailable extends Schema.TaggedError<RecordUnavailable>()("RecordUnavailable", {}) {}

/**
 * Every failure of `self` becomes `RecordUnavailable`, except `EventRefused` and `OutcomeExists`, which pass through,
 * and an interruption, which stays one. `OutcomeExists` is in the result only when `self` can fail with it. The cause
 * is dropped, never logged: a Drizzle query error renders the statement with its bound parameters, which hold event
 * content.
 */
export const narrow = <A, E, R>(
  self: Effect.Effect<A, E, R>,
): Effect.Effect<A, EventRefused | Extract<E, OutcomeExists> | RecordUnavailable, R> =>
  Effect.catchCause(
    self,
    (cause): Effect.Effect<never, EventRefused | Extract<E, OutcomeExists> | RecordUnavailable> => {
      if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
      const failed = (tag: abstract new (...args: never) => unknown) =>
        cause.reasons.some((reason) => Cause.isFailReason(reason) && reason.error instanceof tag);
      if (failed(EventRefused)) return Effect.fail(new EventRefused());
      if (failed(OutcomeExists)) return Effect.fail(new OutcomeExists() as Extract<E, OutcomeExists>);
      return Effect.fail(new RecordUnavailable());
    },
  );

/** Every failure of `self` becomes `RecordUnavailable`; an interruption stays one. The cause is dropped. */
export const unavailable = <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, RecordUnavailable, R> =>
  Effect.catchCause(self, (cause) =>
    Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.fail(new RecordUnavailable()),
  );
