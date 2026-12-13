/**
 * The finance queue's reads and its one send (story 43, REQ-241, REQ-247, REQ-346, AD-16, AD-20, AD-22):
 *
 * - `FinanceQueueQuery`: the `financeQueue` export, tagged `RecordExports`, so a notice of the update stream, a poll,
 *   a reconnect or a recorded verdict refetches it. Its Schema is the API's own (the endpoint's success Schema): the
 *   export is closed, so a value the kernel would never send is refused here as well.
 * - `QueueImageQuery`: one stored receipt image by id, untagged and never stale (AD-22: stored once, never changed),
 *   so a refetch of the export does not ask for it again. `RetryImage` invalidates one failed entry: "Try again".
 * - `SendVerdict`: one `HumanVerdict` (`FinanceVerdict`) and nothing else. The judge is the session's principal,
 *   never a payload field (AD-17). Its body ends in the form's own message for every outcome.
 *
 * Every read and the send go through `ApiClient`; nothing here names a path.
 */
import { VerdictRefused } from "@kernel/domain/errors";
import { ImageId, JobId } from "@kernel/domain/ids";
import { ReceiptApi } from "@kernel/receipts/api";
import { Cause, Effect, Option, Schema } from "effect";
import { Base64 } from "effect/encoding";
import type { HttpApiEndpoint } from "effect/http-api";
import { Command, Query, UiSchema } from "effect/ui";
import { ApiClient } from "../../api/client.js";
import { Failure, projectFailure, settleCommand, statusOf } from "../../api/failure.js";
import { RecordExports } from "../../refresh.js";

type FinanceQueueEndpoint = (typeof ReceiptApi)["groups"]["recordExport"]["endpoints"]["financeQueue"];

/** The `financeQueue` export's Schema, as the API declares it. */
const financeQueueSchema = (): HttpApiEndpoint.Success<FinanceQueueEndpoint> => {
  const [schema] = ReceiptApi.groups.recordExport.endpoints.financeQueue.success;
  if (schema === undefined) throw new Error("the finance-queue endpoint declares no success Schema");
  return schema as HttpApiEndpoint.Success<FinanceQueueEndpoint>;
};

export const FinanceQueueExport = financeQueueSchema();
export type FinanceQueueExport = typeof FinanceQueueExport.Type;
export type FinanceQueueRow = FinanceQueueExport["rows"][number];
export type FinanceQueueDay = FinanceQueueExport["days"][number];
export type FinanceQueueChoices = FinanceQueueExport["choices"][number];

/** Every failure but an interrupt, a defect included, as a field-free `Failure`. */
const settleRead = <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, Failure, R> =>
  Effect.catchCause(self, (cause) =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.interrupt
      : Effect.fail(
          Option.match(Cause.findErrorOption(cause), { onNone: () => Failure.Unexpected(), onSome: projectFailure }),
        ),
  );

/**
 * Decodes the export's JSON and refuses a key it does not name, at any depth: the closed Schema with excess keys an
 * error, so a key the kernel must never send (a decision, a level, a stratum) fails the read instead of being dropped
 * in silence (INV-16).
 */
const decodeClosed = Schema.decodeUnknownEffect(Schema.toCodecJson(FinanceQueueExport));

/** The export's response was not a 200 with a body. Field-free; read as `Unexpected`. */
class FinanceQueueUnreadable extends Schema.TaggedError<FinanceQueueUnreadable>()("FinanceQueueUnreadable", {}) {}

/** Finance's blind queue. */
export class FinanceQueueQuery extends Query.Service<FinanceQueueQuery>()(
  "@kernel/web/financeQueue/FinanceQueueQuery",
  {
    success: FinanceQueueExport,
    error: Failure,
    staleTime: "Infinity",
    tags: [RecordExports],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient;
      return () =>
        client.recordExport.financeQueue({ responseMode: "response-only" }).pipe(
          Effect.flatMap((response) =>
            Effect.andThen(
              response.status === 200 ? Effect.void : Effect.fail(new FinanceQueueUnreadable()),
              response.json,
            ),
          ),
          Effect.flatMap((body) => decodeClosed(body, { onExcessProperty: "error" })),
          settleRead,
        );
    }),
  );
}

/** One stored receipt image, by id, as a `data:` URL of the bytes and the media type sent. */
export class QueueImageQuery extends Query.Service<QueueImageQuery>()("@kernel/web/financeQueue/QueueImageQuery", {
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
          Effect.map(({ headers, body }) => `data:${headers["content-type"]};base64,${Base64.encode(body)}`),
          settleRead,
        );
    }),
  );
}

/** Asks for one image again: its entry is invalidated, and the watched entry refetches at once. Silent. */
export class RetryImage extends Command.Service<RetryImage>()("@kernel/web/financeQueue/RetryImage", {
  args: { imageId: ImageId },
  invalidates: ({ imageId }) => [QueueImageQuery.entry({ imageId })],
}) {
  static readonly layer = this.toLayer(() => Effect.void);
}

/** The verdict as the form holds it once complete. Outcome values are the pack's. */
export const Verdict = Schema.Literals(["accept", "reject"]);
export type Verdict = typeof Verdict.Type;

/** Why a verdict was not recorded: a colleague judged the receipt first (409), or the send failed. */
export const NotRecorded = UiSchema.TaggedEnum({
  JudgedByColleague: {},
  Failed: { failure: Failure },
});
export type NotRecorded = typeof NotRecorded.Type;

/** As a field record, so the form spreads them into its own message union. */
export const sendVerdictMessageFields = {
  SucceededSendVerdict: {},
  FailedSendVerdict: { reason: NotRecorded },
} as const;
export const SendVerdictResult = UiSchema.TaggedEnum(sendVerdictMessageFields);
export type SendVerdictResult = typeof SendVerdictResult.Type;

/** A refusal of the verdict: the API's `VerdictRefused`, decoded, or a bare 409. */
const isRefused = (error: unknown): boolean => error instanceof VerdictRefused || statusOf(error) === 409;

/** Sends one `FinanceVerdict` on the job whose image is shown. */
export class SendVerdict extends Command.Service<SendVerdict>()("@kernel/web/financeQueue/SendVerdict", {
  args: {
    jobId: JobId,
    verdict: Verdict,
    band: Schema.String,
    clause: Schema.String,
    category: Schema.String,
    reason: Schema.String,
  },
  success: SendVerdictResult,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient;
      return ({ jobId, verdict, band, clause, category, reason }) =>
        client.inbox
          .humanVerdict({
            payload: { _tag: "FinanceVerdict", jobId, verdict, form: { band, clause, category, reason } },
          })
          .pipe(
            Effect.as(SendVerdictResult.SucceededSendVerdict()),
            settleCommand(
              (error) =>
                SendVerdictResult.FailedSendVerdict({
                  reason: isRefused(error)
                    ? NotRecorded.JudgedByColleague()
                    : NotRecorded.Failed({ failure: projectFailure(error) }),
                }),
              () =>
                SendVerdictResult.FailedSendVerdict({ reason: NotRecorded.Failed({ failure: Failure.Unexpected() }) }),
            ),
          );
    }),
  );
}
