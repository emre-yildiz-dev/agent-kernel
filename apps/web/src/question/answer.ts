/**
 * A question's reads and its send (story 70, REQ-324, REQ-325, REQ-241, AD-20, AD-21): the `answer` export of one
 * question, and the `Question` in message. Both go through `ApiClient`; neither names a path.
 *
 * - `AnswerQuery` reads the export by question id. It carries the tag `RecordExports`, so every notice of the update
 *   stream, every poll and every reconnect refetches it while it is open. A 409 `NotYetIssued` is not a failure: the
 *   question's workflow still runs, so the result is `Working`. Any other failure is `AnswerUnavailable`.
 * - `SendQuestion` sends one `Question` with the text it is given and nothing else (AD-21 rule 6: no earlier turn). It
 *   is shared by the question field and the card's "Ask again", so it returns its own result and the caller maps it.
 *   The time of the ask is read from the Clock here, so `update` stays pure.
 *
 * The Schemas are the API's own (the endpoints' success Schemas), so the web app restates no row.
 */
import { NotYetIssued, QuestionNoQueryFits, QuestionPastDailyLimit } from "@kernel/domain/errors";
import { QuestionId } from "@kernel/domain/ids";
import { QuestionRefusal } from "@kernel/domain/messages/out/exports/answer";
import { QuestionCost } from "@kernel/domain/messages/out/exports/energy";
import { ReceiptApi } from "@kernel/receipts/api";
import { Cause, DateTime, Effect, Schema } from "effect";
import type { HttpApiEndpoint } from "effect/http-api";
import { Command, Query, UiSchema } from "effect/ui";
import { ApiClient } from "../api/client.js";
import { Failure, projectFailure, settleCommand, statusOf } from "../api/failure.js";
import { RecordExports } from "../refresh.js";

type AnswerEndpoint = (typeof ReceiptApi)["groups"]["recordExport"]["endpoints"]["answer"];

/** The `answer` export's Schema, as the API declares it. */
const answerExportSchema = (): HttpApiEndpoint.Success<AnswerEndpoint> => {
  const [schema] = (ReceiptApi.groups.recordExport.endpoints.answer as unknown as HttpApiEndpoint.Top).success;
  if (schema === undefined) throw new Error("the answer endpoint declares no success Schema");
  return schema as unknown as HttpApiEndpoint.Success<AnswerEndpoint>;
};

export const AnswerExport = answerExportSchema();
export type AnswerExport = typeof AnswerExport.Type;
export type Answered = Extract<AnswerExport["result"], { readonly _tag: "Answered" }>;
export type AnswerRow = Answered["rows"][number];

/** What the export says now: the workflow still runs, or the answer is recorded (answered or refused). */
export const AnswerState = UiSchema.TaggedEnum({
  Working: {},
  Settled: { answer: AnswerExport },
});
export type AnswerState = typeof AnswerState.Type;

/** The answer could not be read. Field-free (AD-18). */
export class AnswerUnavailable extends Schema.TaggedError<AnswerUnavailable>()("AnswerUnavailable", {}) {}

const isNotYetIssued = (error: unknown): boolean => error instanceof NotYetIssued || statusOf(error) === 409;

/** The `answer` export of one question: `Working` while the kernel works on it, `Settled` once it is recorded. */
export class AnswerQuery extends Query.Service<AnswerQuery>()("@kernel/web/question/AnswerQuery", {
  args: { questionId: QuestionId },
  success: AnswerState,
  error: AnswerUnavailable,
  staleTime: "Infinity",
  tags: [RecordExports],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient;
      return ({ questionId }) =>
        client.recordExport.answer({ params: { questionId } }).pipe(
          Effect.map((answer): AnswerState => AnswerState.Settled({ answer })),
          // Every outcome but an interrupt ends in a value or the tag: a cancelled fetch stays cancelled.
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
            const error = Cause.findErrorOption(cause);
            return error._tag === "Some" && isNotYetIssued(error.value)
              ? Effect.succeed(AnswerState.Working())
              : Effect.fail(new AnswerUnavailable());
          }),
        );
    }),
  );
}

/**
 * The question's own metered cost (story 70, AD-21 rule 8): its row of the `energy` export's `perQuestion`, read by an
 * operator's card only, or `null` while the export holds none. The export's default range is the record's last working
 * day, the day a question asked now is received. A failed read is `null` too: the foot line is left out, never zero.
 * Tagged `RecordExports`, so the card reads it again on every notice until it keeps the row.
 */
export class QuestionCostQuery extends Query.Service<QuestionCostQuery>()("@kernel/web/question/QuestionCostQuery", {
  args: { questionId: QuestionId },
  success: Schema.NullOr(QuestionCost),
  staleTime: "Infinity",
  tags: [RecordExports],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient;
      return ({ questionId }) =>
        client.recordExport.energy({ query: {} }).pipe(
          Effect.map((energy) => energy.perQuestion.find((row) => row.questionId === questionId) ?? null),
          Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(null))),
        );
    }),
  );
}

/** What became of one sent `Question`. `at` is when it was asked, from the Clock. */
export const SendOutcome = UiSchema.TaggedEnum({
  /** The Inbox recorded it: its answer will be in the export under this id. */
  SentQuestion: { questionId: QuestionId, at: Schema.DateTimeUtc },
  /** The Inbox refused it at once (422 no query fits, 429 past the daily limit): an answer card with no id. */
  RefusedQuestion: { refusal: QuestionRefusal, at: Schema.DateTimeUtc },
  /** It did not reach the kernel, or the answer was not one the API declares: the composer says so. */
  FailedQuestion: { failure: Failure },
});
export type SendOutcome = typeof SendOutcome.Type;

/**
 * Sends one `Question` with `text` (REQ-324, REQ-241). The field passes the text trimmed of surrounding whitespace and
 * sends nothing for an all-blank field.
 */
export class SendQuestion extends Command.Service<SendQuestion>()("@kernel/web/question/SendQuestion", {
  args: { text: Schema.String },
  success: SendOutcome,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient;
      return ({ text }) =>
        client.inbox.question({ payload: { _tag: "Question", text } }).pipe(
          Effect.flatMap(({ questionId }) =>
            Effect.map(DateTime.now, (at): SendOutcome => SendOutcome.SentQuestion({ questionId, at })),
          ),
          Effect.catchIf(
            (error) => error instanceof QuestionNoQueryFits || error instanceof QuestionPastDailyLimit,
            (error) =>
              Effect.map(
                DateTime.now,
                (at): SendOutcome =>
                  SendOutcome.RefusedQuestion({
                    refusal: error instanceof QuestionPastDailyLimit ? "QuestionPastDailyLimit" : "QuestionNoQueryFits",
                    at,
                  }),
              ),
          ),
          settleCommand(
            (error): SendOutcome => SendOutcome.FailedQuestion({ failure: projectFailure(error) }),
            () => SendOutcome.FailedQuestion({ failure: Failure.Unexpected() }),
          ),
        );
    }),
  );
}
