/**
 * The simulated finance user (story 41, REQ-173, INV-3, INV-16, INV-17): it judges the open rows of the blind queue
 * from the simulation's own right answers, through the typed client only.
 *
 * - INV-16: the queue row names the job, its images and its day, nothing else. The judge maps a row to its answer by
 *   the row's first image id in the `sim` schema, never by anything the kernel decided.
 * - The verdict is the right decision's outcome; the form is the row's kind split into band, clause and category (the
 *   pack's `deriveKind` builds `${band}/${clause}/${category}`), with the right decision's reason.
 * - INV-17: the judge is whoever the client is signed in as; no payload names a user.
 *
 * A row whose image has no right answer, or whose answer does not give a form, is not sent: it is `unknown`.
 */
import type { JobId } from "@kernel/domain/ids";
import type { FinanceQueueRow } from "@kernel/domain/messages/out/exports/financeQueue";
import type { WorkingDay } from "@kernel/domain/vocabulary";
import { DecisionProposal } from "@kernel/receipts/identities";
import { VerdictForm } from "@kernel/receipts/verdictForm";
import { Effect, Exit, Option, Schema } from "effect";
import { SimRepository } from "../receipts/repository.js";
import { stepNames } from "../receipts/steps.js";
import type { RightAnswerRow } from "../scripted/rightAnswers.js";
import type { SimClient } from "../sender/client.js";
import { narrow, tagOf } from "../sender/send.js";

/** The right decision as the judge reads it: its outcome and its reason. */
const RightDecision = Schema.Struct({
  outcome: DecisionProposal.fields.outcome,
  reason: DecisionProposal.fields.reason,
});

const decodeRight = Schema.decodeUnknownExit(RightDecision);
const decodeForm = Schema.decodeUnknownExit(VerdictForm);

/** What finance sends for one row: the outcome beside the blind form. */
export interface Judgement {
  readonly verdict: (typeof DecisionProposal.Type)["outcome"];
  readonly form: VerdictForm;
}

/**
 * The verdict and form of a right-answer row: the outcome and reason of its right decision, the band, clause and
 * category of its kind. Undefined when the row has no right decision, or its kind does not split into exactly three
 * parts that decode as a `VerdictForm`.
 */
export const verdictOf = (row: RightAnswerRow): Judgement | undefined => {
  const right = decodeRight(row.answers[stepNames.decide]?.right);
  if (Exit.isFailure(right)) return undefined;
  const parts = row.kind.split("/");
  if (parts.length !== 3) return undefined;
  const [band, clause, category] = parts;
  const form = decodeForm({ band, clause, category, reason: right.value.reason });
  if (Exit.isFailure(form)) return undefined;
  return { verdict: right.value.outcome, form: form.value };
};

/** What became of one row: the verdict was accepted, refused with its tag, or not sent for want of a right answer. */
export type RowJudged =
  | { readonly _tag: "Accepted"; readonly jobId: JobId; readonly workingDay: WorkingDay }
  | { readonly _tag: "Refused"; readonly jobId: JobId; readonly workingDay: WorkingDay; readonly refusal: string }
  | { readonly _tag: "Unknown"; readonly jobId: JobId; readonly workingDay: WorkingDay };

/** The judgement of a row: its first image's right answer in the `sim` schema, if it gives one. */
const judgementOf = (row: FinanceQueueRow) =>
  Effect.gen(function* () {
    const repository = yield* SimRepository;
    const found = yield* repository.byImage(row.imageIds[0]);
    return Option.flatMap(found, (answer) => Option.fromNullishOr(verdictOf(answer)));
  });

/**
 * Sends one `FinanceVerdict` per row, in order, as the signed-in finance user. A row with no right answer is not sent
 * (`Unknown`); a refused verdict is that row's result (`Refused`, its tag). A failed read of the `sim` schema fails
 * the whole judging with its tag. **Requires:** `SimRepository`.
 */
export const judgeQueue = (options: { readonly finance: SimClient; readonly rows: ReadonlyArray<FinanceQueueRow> }) =>
  Effect.forEach(options.rows, (row) =>
    Effect.gen(function* () {
      const judgement = yield* judgementOf(row);
      const { jobId, workingDay } = row;
      if (Option.isNone(judgement)) return { _tag: "Unknown", jobId, workingDay } satisfies RowJudged as RowJudged;
      return yield* narrow(
        options.finance.inbox.humanVerdict({
          payload: { _tag: "FinanceVerdict", jobId, verdict: judgement.value.verdict, form: judgement.value.form },
        }),
      ).pipe(
        Effect.match({
          onFailure: (error): RowJudged => ({ _tag: "Refused", jobId, workingDay, refusal: tagOf(error) }),
          onSuccess: (): RowJudged => ({ _tag: "Accepted", jobId, workingDay }),
        }),
      );
    }),
  );
