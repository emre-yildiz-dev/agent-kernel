/**
 * `question@1` (story 69, REQ-311 to REQ-318, REQ-548; AD-4, AD-5, AD-21, INV-24): a question is answered by the
 * kernel in two steps. Started by the Inbox when it accepts a `Question`; it waits on nothing.
 *
 * Payload: the question id. Idempotency key: the question id, so the same question started twice is one execution.
 * Result: `answered` or `refused`.
 *
 *   plan → answer
 *
 * `plan` runs the analyst's planning; a refused plan ends the question. `answer` runs the query through the Outbox
 * under the asker's principal, the interpreting run and the citation check, and appends the one `AnswerRecorded` or
 * `QuestionRefused`. See `steps.ts`.
 *
 * `questionWorkflow` is the DEFINITION (the Inbox starts it); `questionLayer` is the HANDLER, which only the worker
 * builds. It is pack-free: the body reads the pack through the `Pack` service.
 */
import { QuestionId } from "@kernel/domain/ids";
import { defineStep, defineWorkflow } from "@kernel/durable";
import { Effect, Schema } from "effect";
import { AnswerResult, answer, answerStep, PlanResult, plan, planStep, type QuestionContext } from "./steps.js";

/** The workflow's name. Frozen once a database holds an execution. */
export const questionWorkflowName = "question@1";

/** What a question ends in: a tag. */
export const QuestionResult = Schema.Literals(["answered", "refused"]);
export type QuestionResult = typeof QuestionResult.Type;

/** THE question's definition: `question@1`, payload the question id, keyed by it. */
export const questionWorkflow = defineWorkflow({
  name: questionWorkflowName,
  payload: { questionId: QuestionId },
  idempotencyKey: ({ questionId }) => questionId,
  success: QuestionResult,
});

const body = (ctx: QuestionContext) =>
  Effect.gen(function* () {
    const planned = yield* defineStep({ name: planStep, success: PlanResult, execute: plan(ctx) });
    if (planned === "Refused") return "refused" as const;
    const answered = yield* defineStep({ name: answerStep, success: AnswerResult, execute: answer(ctx) });
    return answered === "Answered" ? ("answered" as const) : ("refused" as const);
  });

/** THE question's handler: registered by the worker only. */
export const questionLayer = questionWorkflow.layer(({ questionId }, executionId) => body({ questionId, executionId }));
