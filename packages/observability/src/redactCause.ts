import { Cause, Effect } from "effect";
import { errorTagOfValue } from "./errorTag.js";

/**
 * A defect's stand-in, carrying its type and nothing else.
 *
 * `name` is what `@effect/opentelemetry` copies into a span's `exception.type` (`OtelTracer.ts`, span end ->
 * `recordException`), and `_tag` is what `errorTagOf` reads. Both survive. The original `message` and `stack`
 * do not.
 *
 * Extends `Error` because `Cause.prettyErrors` expects one; a plain object would render its own fields.
 *
 * The message repeats the tag on purpose. The span end also calls
 * `setStatus({ code: ERROR, message: errors[0].message })`, which ships the message alone, so without the tag
 * the span status would name nothing.
 */
export class RedactedDefect extends Error {
  readonly _tag: string;
  constructor(errorTag: string) {
    super(`${errorTag}: details withheld by redactCause, the type is the pivot`);
    this.name = errorTag;
    this._tag = errorTag;
    // A header with no frames, set explicitly. Otherwise `Error` captures the frames of `redactCause`'s own
    // callback, and `exception.stacktrace` would point at the redactor. Setting the exact header that Effect's
    // stack cleaner computes (`${name}: ${message}`) makes it keep the header and append the reason's
    // `effect/Cause/StackTrace` annotation, the frame that names where the failure happened. Assignment rather
    // than `delete this.stack` keeps this independent of how the engine (V8 or JavaScriptCore) installs `stack`.
    this.stack = `${errorTag}: ${this.message}`;
  }
}

/**
 * Replaces every defect in a cause with a {@link RedactedDefect}.
 *
 * WHY. At span end `@effect/opentelemetry` renders
 * `Cause.prettyErrors(exit.cause, { includeCauseInStack: true })` into `recordException` (`exception.type`,
 * `exception.message`, `exception.stacktrace`) AND into `setStatus({ message })`. `prettyErrors` invokes every
 * error's `message` getter and walks the nested `cause` chain into the stack, so an unredacted defect ships
 * driver text, SQL and provider bodies.
 *
 * Fail reasons are left alone. That is a limit, not a safety claim: the signature is `Cause<E> -> Cause<E>` and
 * this function cannot conjure a replacement `E`. The fail channel must be made field-free where the error is
 * constructed, which is why {@link withRedactedDefects} demands `E = never`. An interrupt passes through.
 *
 * Returns the input unchanged when there is nothing to redact.
 *
 * TWO MECHANISMS, ONE RULE. This function projects the die channel before a span WE own ends; it is keyed by
 * type. `spans/redactingSpanProcessor.ts` scrubs the LIBRARY spans at export; it is keyed by name and
 * attribute. Neither substitutes for the other, and neither covers the fail channel.
 */
export const redactCause = <E>(cause: Cause.Cause<E>): Cause.Cause<E> => {
  if (!Cause.hasDies(cause)) return cause;
  return Cause.fromReasons(
    cause.reasons.map((reason) =>
      Cause.isDieReason(reason)
        ? Cause.makeDieReason(new RedactedDefect(errorTagOfValue(reason.defect) ?? "UnknownError"))
            // The annotations are carried across. Effect's renderer appends the `effect/Cause/StackTrace`
            // annotation (a file, line and span name, no payload) to the rendered stack, so dropping them would
            // delete the frame that says where the failure happened.
            //
            // `Cause.reasonAnnotations(reason)` rather than `reason.annotations`: `annotate` reads the internal
            // map off its argument, and passing the raw map typechecks but throws at run time.
            .annotate(Cause.reasonAnnotations(reason))
        : reason,
    ),
  );
};

/**
 * Effect-level {@link redactCause}, restricted to an already-terminal failure channel.
 *
 * `E = never` is the enforcement: this redacts die reasons only, so applying it to an effect that can still
 * fail would give a false sense of coverage. Apply it where the pipe has already run `Effect.orDie`.
 */
export const withRedactedDefects = <A, R>(effect: Effect.Effect<A, never, R>): Effect.Effect<A, never, R> =>
  // `catchCause` also observes interrupts; `redactCause` leaves those reasons alone and `failCause` re-raises
  // the cause, so an interrupted fiber stays interrupted.
  Effect.catchCause(effect, (cause) => Effect.failCause(redactCause(cause)));
