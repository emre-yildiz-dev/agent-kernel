/**
 * The run trace's reads (story 33, REQ-246, REQ-346, AD-20, AD-22): the `jobs` export for the rail, the `trace` export
 * of the chosen job, and the job's one stored image. These are the screen's only network reads, each through the
 * typed client. The `jobs` export carries `RecordExports`, so every notice of the update stream refetches it. The
 * trace is untagged (story 107, REQ-637): the root runs `RefetchTrace` for a notice that names the shown job, a poll or
 * a reconnect, coalesced. The image is never stored twice nor changed (AD-22), so it is untagged and never stale: one
 * request per image id.
 *
 * The Schemas of the two exports are the API's own (the endpoint's success Schema), so the screen decodes exactly what
 * the server encodes and restates nothing.
 */
import { NotVisible } from "@kernel/domain/errors";
import { ImageId, JobId } from "@kernel/domain/ids";
import { ReceiptApi } from "@kernel/receipts/api";
import { Cause, Duration, Effect, Option, Schema } from "effect";
import type { HttpApiEndpoint } from "effect/http-api";
import { Command, Query, UiSchema } from "effect/ui";
import { ApiClient } from "../../api/client.js";
import { Failure, projectFailure, statusOf } from "../../api/failure.js";
import { RecordExports } from "../../refresh.js";

const endpoints = ReceiptApi.groups.recordExport.endpoints;

/** The success Schema an endpoint declares: the one Schema of its success set. */
const successOf = <E extends HttpApiEndpoint.Constraint>(endpoint: E): HttpApiEndpoint.Success<E> => {
  const [schema] = (endpoint as unknown as HttpApiEndpoint.Top).success;
  return schema as unknown as HttpApiEndpoint.Success<E>;
};

export const TraceExport = successOf(endpoints.trace);
export type TraceExport = typeof TraceExport.Type;
export type TraceEntry = TraceExport["entries"][number];

export const JobsExport = successOf(endpoints.jobs);
export type JobsExport = typeof JobsExport.Type;
export type JobsRow = JobsExport["rows"][number];

/** Why the trace is not shown: no job has the id, or the server could not be read. */
export const TraceFailure = UiSchema.TaggedEnum({
  NotFound: {},
  Failed: { failure: Failure },
});
export type TraceFailure = typeof TraceFailure.Type;

const isJobId = Schema.is(JobId);

/**
 * Ends a read in a typed failure for every outcome but an interrupt: a typed error goes through `onError`, a defect
 * (an undeclared status the client could not decode, say) is `onDefect`. A query's result then holds a field-free tag
 * only, never a client error with its request and response.
 */
export const settleRead =
  <E, F>(onError: (error: E) => F, onDefect: () => F) =>
  <A, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, F, R> =>
    Effect.catchCause(self, (cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.fail(Option.match(Cause.findErrorOption(cause), { onNone: onDefect, onSome: onError })),
    );

/** A 404 is the API's `NotVisible`, decoded, or a bare status. */
const isNotFound = (error: unknown): boolean => error instanceof NotVisible || statusOf(error) === 404;

/** The `jobs` export: every job, oldest first. */
export class JobsQuery extends Query.Service<JobsQuery>()("@kernel/web/trace/JobsQuery", {
  success: JobsExport,
  error: Failure,
  staleTime: "Infinity",
  tags: [RecordExports],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient;
      return () => client.recordExport.jobs().pipe(settleRead(projectFailure, () => Failure.Unexpected()));
    }),
  );
}

/**
 * The `trace` export of one job. An id that is not a job id is `NotFound` without a request; a 404 is `NotFound`;
 * anything else is `Failed`.
 */
export class TraceQuery extends Query.Service<TraceQuery>()("@kernel/web/trace/TraceQuery", {
  args: { jobId: Schema.String },
  success: TraceExport,
  error: TraceFailure,
  // Always stale: a job's trace fetched while it was on screen is fetched again when the job is shown again, since
  // nothing refetches the trace of a job not on screen. A stale entry is still drawn at once.
  staleTime: 0,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient;
      return ({ jobId }) =>
        isJobId(jobId)
          ? client.recordExport.trace({ params: { jobId } }).pipe(
              settleRead(
                (error) =>
                  isNotFound(error) ? TraceFailure.NotFound() : TraceFailure.Failed({ failure: projectFailure(error) }),
                () => TraceFailure.Failed({ failure: Failure.Unexpected() }),
              ),
            )
          : Effect.fail(TraceFailure.NotFound());
    }),
  );
}

/** Notices that arrive within this window of the first make one refetch of a trace. */
export const TRACE_COALESCE: Duration.Duration = Duration.seconds(1);

/**
 * Refetches one job's trace, coalescing (story 107, REQ-637): a run for a job already waiting returns at once; the
 * first waits `TRACE_COALESCE`, then invalidates the entry, and a watched entry refetches at once. Silent.
 *
 * Not `invalidates` with `mode: "switch"`: `invalidates` applies however the run exits, so it would coalesce nothing.
 */
export class RefetchTrace extends Command.Service<RefetchTrace>()("@kernel/web/trace/RefetchTrace", {
  args: { jobId: Schema.String },
}) {
  static readonly layer = this.toLayer(
    Effect.sync(() => {
      const pending = new Set<string>();
      return ({ jobId }: { readonly jobId: string }) =>
        Effect.suspend(() => {
          if (pending.has(jobId)) return Effect.void;
          pending.add(jobId);
          return Effect.sleep(TRACE_COALESCE).pipe(
            Effect.andThen(TraceQuery.invalidate({ jobId })),
            Effect.ensuring(Effect.sync(() => pending.delete(jobId))),
          );
        });
    }),
  );
}

/** Base64 of the bytes, in chunks: one spread of a 3 MB image would overflow the stack. */
const base64Of = (bytes: Uint8Array): string => {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  }
  return btoa(binary);
};

/** The stored image of a job, by its id (AD-22 rule 6), as a `data:` URL of the bytes and the media type sent. */
export class ReceiptImageQuery extends Query.Service<ReceiptImageQuery>()("@kernel/web/trace/ReceiptImageQuery", {
  args: { imageId: ImageId },
  success: Schema.String,
  error: Failure,
  staleTime: "Infinity",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient;
      return ({ imageId }) =>
        client.recordExport.image({ params: { imageId } }).pipe(
          Effect.map(({ body, headers }) => `data:${headers["content-type"]};base64,${base64Of(body)}`),
          settleRead(projectFailure, () => Failure.Unexpected()),
        );
    }),
  );
}
