/**
 * The energy screen's one read (story 44, REQ-249, AD-20): the `energy` export from working day 0 to the last day the
 * record holds (the export's own default for `toDay`), through the typed client. It carries `RecordExports`, so a
 * notice of the root's update stream refetches it, and "Try again" runs the same `RefetchExports`. The screen opens no
 * stream of its own.
 *
 * The success Schema is the domain's `EnergyExport`, the endpoint's own, so the screen decodes what the server encodes.
 */
import type { EnergyExport } from "@kernel/domain/messages/out/exports/energy";
import { EnergyExport as EnergyExportSchema } from "@kernel/domain/messages/out/exports/energy";
import { WorkingDay } from "@kernel/domain/vocabulary";
import { Cause, Effect, Option } from "effect";
import { Query } from "effect/ui";
import { ApiClient } from "../../api/client.js";
import { Failure, projectFailure } from "../../api/failure.js";
import { RecordExports } from "../../refresh.js";

export type { EnergyExport };
export type EnergyRow = EnergyExport["perDecision"][number];

/** The first working day the screen reads: working day 0, the simulation's seed day, then every recorded day. */
export const FIRST_DAY = WorkingDay.make(0);

/** The `energy` export over every recorded working day. Any failure is a field-free `Failure`. */
export class EnergyQuery extends Query.Service<EnergyQuery>()("@kernel/web/energy/EnergyQuery", {
  success: EnergyExportSchema,
  error: Failure,
  staleTime: "Infinity",
  tags: [RecordExports],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient;
      return () =>
        client.recordExport.energy({ query: { fromDay: FIRST_DAY } }).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.fail(
                  Option.match(Cause.findErrorOption(cause), {
                    onNone: () => Failure.Unexpected(),
                    onSome: projectFailure,
                  }),
                ),
          ),
        );
    }),
  );
}
