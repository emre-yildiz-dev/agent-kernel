/**
 * The settings screen's read (story 62, REQ-252, AD-20): the `settingsLog` export, through the typed client. It carries
 * `RecordExports`, so a notice of the update stream, a poll, a reconnect or a sent change refetches it. Its Schema is
 * the API's own (the endpoint's success Schema), so the screen decodes exactly what the server encodes.
 */
import { ReceiptApi } from "@kernel/receipts/api";
import { Cause, Effect, Option } from "effect";
import type { HttpApiEndpoint } from "effect/http-api";
import { Query } from "effect/ui";
import { ApiClient } from "../../api/client.js";
import { Failure, projectFailure } from "../../api/failure.js";
import { RecordExports } from "../../refresh.js";

const endpoints = ReceiptApi.groups.recordExport.endpoints;

/** The success Schema an endpoint declares: the one Schema of its success set. */
const successOf = <E extends HttpApiEndpoint.Constraint>(endpoint: E): HttpApiEndpoint.Success<E> => {
  const [schema] = (endpoint as unknown as HttpApiEndpoint.Top).success;
  return schema as unknown as HttpApiEndpoint.Success<E>;
};

export const SettingsLogExport = successOf(endpoints.settingsLog);
export type SettingsLogExport = typeof SettingsLogExport.Type;
export type SettingChange = SettingsLogExport["changes"][number];
export type CurrentSetting = SettingsLogExport["current"][number];
export type BundleListing = SettingsLogExport["bundles"][number];
export type ModelListing = SettingsLogExport["models"]["teacher"];
export type SuggestedBudget = NonNullable<SettingsLogExport["suggestedBudgets"]>[number];

/** Every failure but an interrupt, a defect included, as a field-free `Failure`. */
const settleRead = <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, Failure, R> =>
  Effect.catchCause(self, (cause) =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.interrupt
      : Effect.fail(
          Option.match(Cause.findErrorOption(cause), { onNone: () => Failure.Unexpected(), onSome: projectFailure }),
        ),
  );

/** The settings log: current settings, every operator change, the bundles and the model references. */
export class SettingsLogQuery extends Query.Service<SettingsLogQuery>()("@kernel/web/settings/SettingsLogQuery", {
  success: SettingsLogExport,
  error: Failure,
  staleTime: "Infinity",
  tags: [RecordExports],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient;
      return () => client.recordExport.settingsLog().pipe(settleRead);
    }),
  );
}
