/**
 * The chat's reads (story 32, REQ-245, AD-20, AD-22 rule 6): the employee's `jobs` export, and one stored receipt image
 * by id. Both go through `ApiClient`; neither names a path.
 *
 * - `JobsQuery` carries the tag `RecordExports`, so a notice on the update stream, a poll, or a sent job refetches it.
 *   Its Schema is the API's own: read from `ReceiptApi`'s `jobs` endpoint, so the web app restates no row.
 * - `ReceiptImage` turns the stored bytes into a `data:` URL: no object URL to revoke, and no API path in the view.
 *   The image is stored once and never changed (AD-22), so it never goes stale.
 *
 * Each fetcher is total: a failure, a defect included, becomes a field-free tag the view draws.
 */

import { ImageId } from "@kernel/domain/ids";
import { ReceiptApi } from "@kernel/receipts/api";
import { Cause, Effect, Schema } from "effect";
import { Base64 } from "effect/encoding";
import type { HttpApiEndpoint } from "effect/http-api";
import { Query } from "effect/ui";
import { ApiClient } from "../../api/client.js";
import { RecordExports } from "../../refresh.js";

/** Every failure but an interrupt, a defect included, as `error`: a cancelled fetch stays cancelled. */
const failAs =
  <E2>(error: E2) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E2, R> =>
    Effect.catchCause(self, (cause) => (Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.fail(error)));

type JobsEndpoint = (typeof ReceiptApi)["groups"]["recordExport"]["endpoints"]["jobs"];

/** The `jobs` export's Schema, as the API declares it. */
const jobsExportSchema = (): HttpApiEndpoint.Success<JobsEndpoint> => {
  const [schema] = ReceiptApi.groups.recordExport.endpoints.jobs.success;
  if (schema === undefined) throw new Error("the jobs endpoint declares no success Schema");
  return schema as HttpApiEndpoint.Success<JobsEndpoint>;
};

export const JobsExport = jobsExportSchema();
export type JobsExport = typeof JobsExport.Type;
export type JobsRow = JobsExport["rows"][number];

/** The jobs export could not be read. Field-free (AD-18). */
export class JobsUnavailable extends Schema.TaggedError<JobsUnavailable>()("JobsUnavailable", {}) {}

/** The employee's jobs, each with its out message once there is one. */
export class JobsQuery extends Query.Service<JobsQuery>()("@kernel/web/chat/JobsQuery", {
  success: JobsExport,
  error: JobsUnavailable,
  staleTime: "Infinity",
  tags: [RecordExports],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient;
      return () => client.recordExport.jobs().pipe(failAs(new JobsUnavailable()));
    }),
  );
}

/** A stored image could not be read. Field-free. */
export class ImageUnavailable extends Schema.TaggedError<ImageUnavailable>()("ImageUnavailable", {}) {}

/** One stored receipt image, by id, as a `data:` URL of its media type. */
export class ReceiptImage extends Query.Service<ReceiptImage>()("@kernel/web/chat/ReceiptImage", {
  args: { imageId: ImageId },
  success: Schema.String,
  error: ImageUnavailable,
  staleTime: "Infinity",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient;
      return ({ imageId }) =>
        client.recordExport.image({ params: { imageId } }).pipe(
          Effect.map(({ headers, body }) => `data:${headers["content-type"]};base64,${Base64.encode(body)}`),
          failAs(new ImageUnavailable()),
        );
    }),
  );
}
