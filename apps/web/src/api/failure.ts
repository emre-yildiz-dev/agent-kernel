/**
 * A failure a Command cannot name as a declared API error, collapsed to a field-free tag (story 31, AD-18). A client
 * error holds the request, the response and a cause chain, and Effect UI's message log records every message: a tag
 * with nowhere to put a value cannot leak one. Ported in shape from the template's `api/failure.ts`.
 */
import { Cause, Effect, Option } from "effect";
import { HttpClientError } from "effect/http";
import { UiSchema } from "effect/ui";

export const Failure = UiSchema.TaggedEnum({
  /** No response reached the app. */
  Offline: {},
  /** Anything else: an undeclared status, a body that did not decode, a defect. */
  Unexpected: {},
});
export type Failure = typeof Failure.Type;

/** The status of the response an `HttpClientError` carries, if it has one. */
export const statusOf = (error: unknown): number | undefined =>
  HttpClientError.isHttpClientError(error) ? error.response?.status : undefined;

export const projectFailure = (error: unknown): Failure =>
  HttpClientError.isHttpClientError(error) && error.reason._tag === "TransportError"
    ? Failure.Offline()
    : Failure.Unexpected();

/** What a person reads for a collapsed failure. */
export const failureCopy = (failure: Failure): string =>
  failure._tag === "Offline"
    ? "The server could not be reached. Check the connection and try again."
    : "The server did not answer as expected. Try again.";

/**
 * Ends a Command body in a message for every outcome but an interrupt. A typed failure goes to `onFailure`, a defect
 * to `onDefect`, which gets nothing from the cause. An interrupt stays one: a cancelled Command is not a failure.
 * Without it a defect fails the instance that issued the Command (`repos/effect/packages/effect/src/ui/Command.ts`).
 */
export const settleCommand =
  <E, M>(onFailure: (error: E) => M, onDefect: () => M) =>
  <A, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A | M, never, R> =>
    Effect.catchCause(self, (cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.succeed(Option.match(Cause.findErrorOption(cause), { onNone: onDefect, onSome: onFailure })),
    );
