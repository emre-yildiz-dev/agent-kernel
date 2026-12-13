/**
 * The one mapper from a kernel failure to an HTTP answer (story 25, AD-18, INV-18). Every handler of the Inbox's and
 * the Outbox's endpoints ends in `toDeclared(endpoint)`:
 *
 * - a typed failure whose `_tag` is one the endpoint declares (its own error list and its middleware's) leaves as the
 *   declared class of that tag, with the status the API gives it;
 * - anything else (an undeclared tag, a defect, a failure with no tag) is a server fault: an empty 500. It counts once
 *   in `kernel_server_undeclared_failures_total` and logs one line with its tag only, never its cause, which can hold
 *   SQL, driver text or content.
 *
 * An interruption stays an interruption. Errors are field-free, so a declared class is decoded from `{ _tag }` alone.
 */
import { errorTagOf } from "@kernel/observability/errorTag";
import { Cause, Effect, Exit, Metric, Option, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import type { HttpApiEndpoint } from "effect/http-api";

/** Failures the server answered as a server fault, by the failure's tag. */
export const undeclaredFailuresTotal = Metric.counter("kernel_server_undeclared_failures_total", {
  description: "Failures of a handler that its endpoint does not declare, answered as a server fault",
  incremental: true,
});

/** The tag of a typed failure, if it has one. */
const tagOfFailure = (error: unknown): string | undefined => {
  if (typeof error !== "object" || error === null) return undefined;
  const tag = (error as { readonly _tag?: unknown })._tag;
  return typeof tag === "string" ? tag : undefined;
};

/**
 * The error schemas an endpoint declares: its own error list, then its middlewares' (`Session`: `NoSession`,
 * `RoleRefused`), as `HttpApiEndpoint.getErrorSchemas` reads them (internal upstream).
 */
export const errorSchemasOf = (endpoint: HttpApiEndpoint.Top): ReadonlyArray<Schema.Top> => {
  const schemas = [...endpoint.error];
  for (const middleware of endpoint.middlewares) {
    // A documented narrowing: a middleware key carries its declared errors (`HttpApiMiddleware.Service`).
    const errors = (middleware as unknown as { readonly error?: ReadonlySet<Schema.Top> }).error;
    if (errors !== undefined) schemas.push(...errors);
  }
  return schemas;
};

/** The declared error of `tag` for an endpoint: a fresh instance of the class its error list names, or none. */
export const declaredErrorOf = (endpoint: HttpApiEndpoint.Top) => {
  const decoders = errorSchemasOf(endpoint).map((schema) =>
    // A documented narrowing: an error schema decodes the encoded body it was built from.
    Schema.decodeUnknownExit(schema as unknown as Schema.ConstraintDecoder<unknown>),
  );
  return (tag: string): Option.Option<unknown> => {
    for (const decode of decoders) {
      const exit = decode({ _tag: tag });
      if (Exit.isSuccess(exit)) return Option.some(exit.value);
    }
    return Option.none();
  };
};

/** The answer to a failure no endpoint declares: counted, logged by tag, an empty 500. */
const serverFault = (cause: Cause.Cause<unknown>) =>
  Effect.as(reportUndeclared(cause), HttpServerResponse.empty({ status: 500 }));

/** Counts an undeclared failure under its tag and logs one line with the tag only, never the cause. */
export const reportUndeclared = (cause: Cause.Cause<unknown>) => {
  const tag = errorTagOf(cause);
  return Effect.gen(function* () {
    yield* undeclaredFailuresTotal.pipe(Metric.withAttributes({ "error.tag": tag }), Metric.update(1));
    yield* Effect.logError("undeclared failure").pipe(Effect.annotateLogs({ "error.tag": tag }));
  });
};

/**
 * Maps every failure of a handler to the endpoint's declared error of the same tag, else to a server fault. The
 * error channel is typed `never`: what it fails with is, by construction, one of the endpoint's declared errors.
 */
export const toDeclared = (endpoint: HttpApiEndpoint.Top) => {
  const declared = declaredErrorOf(endpoint);
  return <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A | HttpServerResponse.HttpServerResponse, never, R> =>
    Effect.catchCause(self, (cause) => {
      if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause as Cause.Cause<never>);
      const failure = cause.reasons.find(Cause.isFailReason);
      const tag = failure === undefined ? undefined : tagOfFailure(failure.error);
      // Only a typed failure, never a defect, may leave as a declared error.
      const known = tag === undefined || cause.reasons.some(Cause.isDieReason) ? Option.none() : declared(tag);
      return Option.isSome(known) ? Effect.fail(known.value as never) : serverFault(cause);
    });
};
