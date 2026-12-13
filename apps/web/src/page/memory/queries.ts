/**
 * Memory's read and the review of a proposal (story 61, REQ-241, REQ-248, REQ-253, AD-11, AD-16, AD-17, AD-20):
 *
 * - `MemoryQuery`: the `memory` export, tagged `RecordExports`, so a notice of the update stream, a poll, a reconnect
 *   or a recorded review refetches it. Its Schema is the API's own and the read is strict: the closed Schema with
 *   excess keys an error, so a key the kernel must never send fails the read instead of being dropped in silence. The
 *   args name a run only for the operator's "A run's input"; a run the server does not know is `NoRun` (404), kept
 *   apart from every other failure, and an id that is not a run id is `NoRun` without a request.
 * - `SendReview`: one `HumanVerdict` (`Review` of a precedent proposal) and nothing else. The reviewer is the session's
 *   principal, never a payload field (AD-11, AD-17). Its body ends in the form's own message for every outcome; the
 *   three refusals the endpoint declares are told apart by their decoded class.
 *
 * Every read and the send go through `ApiClient`; nothing here names a path.
 */
import { MemoryAtCapacity, ProposalNotFound, ProposalReviewed } from "@kernel/domain/errors";
import { ProposalId, RunId } from "@kernel/domain/ids";
import { ReceiptApi } from "@kernel/receipts/api";
import { Cause, Effect, Option, Schema } from "effect";
import type { HttpApiEndpoint } from "effect/http-api";
import { Command, Query, UiSchema } from "effect/ui";
import { ApiClient } from "../../api/client.js";
import { Failure, projectFailure, settleCommand } from "../../api/failure.js";
import { RecordExports } from "../../refresh.js";

type MemoryEndpoint = (typeof ReceiptApi)["groups"]["recordExport"]["endpoints"]["memory"];

/** The `memory` export's Schema, as the API declares it. */
const memorySchema = (): HttpApiEndpoint.Success<MemoryEndpoint> => {
  const [schema] = ReceiptApi.groups.recordExport.endpoints.memory.success;
  if (schema === undefined) throw new Error("the memory endpoint declares no success Schema");
  return schema as HttpApiEndpoint.Success<MemoryEndpoint>;
};

export const MemoryExport = memorySchema();
export type MemoryExport = typeof MemoryExport.Type;
export type MemoryPrecedent = MemoryExport["precedents"][number];
export type MemoryCapacity = MemoryExport["capacity"][number];
export type MemoryVersion = MemoryExport["versions"][number];
export type MemoryMerge = MemoryExport["merges"][number];
export type PendingMerge = MemoryExport["pendingMerges"][number];
export type MemoryProposal = MemoryExport["proposals"][number];
export type ArchivedPrecedent = MemoryExport["archive"][number];
export type HandedInput = NonNullable<MemoryExport["handedInput"]>;

/** Why memory is not shown: the named run is unknown, or the export could not be read. */
export const MemoryFailure = UiSchema.TaggedEnum({
  NoRun: {},
  Failed: { failure: Failure },
});
export type MemoryFailure = typeof MemoryFailure.Type;

const failed = (failure: Failure) => MemoryFailure.Failed({ failure });

/** Every failure but an interrupt, a defect included, as a field-free `MemoryFailure`. */
const settleRead = <A, R>(self: Effect.Effect<A, MemoryFailure | unknown, R>): Effect.Effect<A, MemoryFailure, R> =>
  Effect.catchCause(self, (cause) =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.interrupt
      : Effect.fail(
          Option.match(Cause.findErrorOption(cause), {
            onNone: () => failed(Failure.Unexpected()),
            onSome: (error) => (MemoryFailure.is("NoRun")(error) ? error : failed(projectFailure(error))),
          }),
        ),
  );

/** Decodes the export's JSON and refuses a key it does not name, at any depth (like the finance queue's read). */
const decodeClosed = Schema.decodeUnknownEffect(Schema.toCodecJson(MemoryExport));

/** The export's response was not a 200 with a body. Field-free; read as `Unexpected`. */
class MemoryUnreadable extends Schema.TaggedError<MemoryUnreadable>()("MemoryUnreadable", {}) {}

const isRunId = Schema.is(RunId);

/** The `memory` export; with `runId`, the operator's read of that run's handed input. */
export class MemoryQuery extends Query.Service<MemoryQuery>()("@kernel/web/memory/MemoryQuery", {
  args: { runId: Schema.optional(Schema.String) },
  success: MemoryExport,
  error: MemoryFailure,
  staleTime: "Infinity",
  tags: [RecordExports],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient;
      return ({ runId }) => {
        if (runId !== undefined && !isRunId(runId)) return Effect.fail(MemoryFailure.NoRun());
        return client.recordExport
          .memory({ query: runId === undefined ? {} : { runId }, responseMode: "response-only" })
          .pipe(
            Effect.flatMap((response) =>
              Effect.andThen(
                response.status === 200
                  ? Effect.void
                  : Effect.fail<MemoryFailure | MemoryUnreadable>(
                      response.status === 404 && runId !== undefined ? MemoryFailure.NoRun() : new MemoryUnreadable(),
                    ),
                response.json,
              ),
            ),
            Effect.flatMap((body) => decodeClosed(body, { onExcessProperty: "error" })),
            settleRead,
          );
      };
    }),
  );
}

/** Why a review was not recorded: one of the endpoint's three refusals, or the send failed. */
export const ReviewNotRecorded = UiSchema.TaggedEnum({
  ProposalGone: {},
  ReviewedFirst: {},
  AtCapacity: {},
  Failed: { failure: Failure },
});
export type ReviewNotRecorded = typeof ReviewNotRecorded.Type;

/** As a field record, so the form spreads them into its own message union. */
export const sendReviewMessageFields = {
  SucceededSendReview: {},
  FailedSendReview: { reason: ReviewNotRecorded },
} as const;
export const SendReviewResult = UiSchema.TaggedEnum(sendReviewMessageFields);
export type SendReviewResult = typeof SendReviewResult.Type;

const notRecordedOf = (error: unknown): ReviewNotRecorded =>
  error instanceof ProposalNotFound
    ? ReviewNotRecorded.ProposalGone()
    : error instanceof ProposalReviewed
      ? ReviewNotRecorded.ReviewedFirst()
      : error instanceof MemoryAtCapacity
        ? ReviewNotRecorded.AtCapacity()
        : ReviewNotRecorded.Failed({ failure: projectFailure(error) });

/** Sends one `Review` of a precedent proposal: approve or reject, with the reviewer's reason as its note. */
export class SendReview extends Command.Service<SendReview>()("@kernel/web/memory/SendReview", {
  args: { proposalId: ProposalId, approve: Schema.Boolean, note: Schema.NonEmptyString },
  success: SendReviewResult,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient;
      return ({ proposalId, approve, note }) =>
        client.inbox
          .humanVerdict({ payload: { _tag: "Review", subject: { _tag: "Precedent", proposalId }, approve, note } })
          .pipe(
            Effect.as(SendReviewResult.SucceededSendReview()),
            settleCommand(
              (error) => SendReviewResult.FailedSendReview({ reason: notRecordedOf(error) }),
              () =>
                SendReviewResult.FailedSendReview({
                  reason: ReviewNotRecorded.Failed({ failure: Failure.Unexpected() }),
                }),
            ),
          );
    }),
  );
}
