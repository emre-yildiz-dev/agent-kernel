/**
 * The drill screen's one read (story 56, REQ-254, AD-20): the `drill` export through the typed client. The endpoint
 * takes no query, so the export is read from working day 0 to the last day the record holds. It carries
 * `RecordExports`, so a notice of the root's update stream refetches it, and "Try again" runs the same
 * `RefetchExports`. The screen opens no stream of its own. Any failure ends as a field-free `Failure`.
 *
 * The success Schema is the domain's `DrillExport`, the endpoint's own, so the screen decodes what the server encodes.
 *
 * `DrillEvalsQuery` (story 56, REQ-568): the `evals` export, read for beat 2 only: the look each signed version passed
 * at and its signer. Same tags, so the update stream refetches both.
 */
import type { DrillRow } from "@kernel/domain/messages/out/exports/drill";
import { DrillExport } from "@kernel/domain/messages/out/exports/drill";
import { EvalsExport } from "@kernel/domain/messages/out/exports/evals";
import { Effect } from "effect";
import { Query } from "effect/ui";
import { ApiClient } from "../../api/client.js";
import { Failure, projectFailure } from "../../api/failure.js";
import { RecordExports } from "../../refresh.js";
import { settleRead } from "../trace/queries.js";

export type { DrillRow };
export type DrillValue = typeof DrillExport.Type;
export type DrillEvalsValue = typeof EvalsExport.Type;

/** The `drill` export over every recorded working day. */
export class DrillQuery extends Query.Service<DrillQuery>()("@kernel/web/drill/DrillQuery", {
  success: DrillExport,
  error: Failure,
  staleTime: "Infinity",
  tags: [RecordExports],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient;
      return () => client.recordExport.drill().pipe(settleRead(projectFailure, () => Failure.Unexpected()));
    }),
  );
}

/** The `evals` export, for the promotion's look and signer on beat 2. */
export class DrillEvalsQuery extends Query.Service<DrillEvalsQuery>()("@kernel/web/drill/DrillEvalsQuery", {
  success: EvalsExport,
  error: Failure,
  staleTime: "Infinity",
  tags: [RecordExports],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient;
      return () => client.recordExport.evals().pipe(settleRead(projectFailure, () => Failure.Unexpected()));
    }),
  );
}
