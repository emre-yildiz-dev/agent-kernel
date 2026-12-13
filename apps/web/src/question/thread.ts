/**
 * A question in a thread (story 70, REQ-324, REQ-325, AD-21 rule 6): what the person asked, when, and what the Inbox
 * made of it. The history lives in the client's model only: no export lists a person's questions, so a reload loses
 * it. The model of the kernel never sees it again: each question is sent alone.
 *
 * `QuestionEntry` draws one entry as mockups 01 and 03 do: the person's own message (`.msg-out--text`), then the
 * answer card under it.
 */
import { QuestionId } from "@kernel/domain/ids";
import { QuestionRefusal } from "@kernel/domain/messages/out/exports/answer";
import { DateTime, Schema } from "effect";
import { UiSchema } from "effect/ui";
import type { Html } from "effect/ui/html";
import type { SendOutcome } from "./answer.js";

/** Who asks: the employee's chat or the operator's console. It sets the card's words and its time zone. */
export const AskSurface = Schema.Literals(["employee", "operator"]);
export type AskSurface = typeof AskSurface.Type;

/** What the Inbox made of a sent question. */
export const AskedOutcome = UiSchema.TaggedEnum({
  /** Recorded: the answer is read from the export by this id. */
  Sent: { questionId: QuestionId },
  /** Refused at once (422, 429): the card says why, and reads nothing. */
  Refused: { refusal: QuestionRefusal },
});
export type AskedOutcome = typeof AskedOutcome.Type;

/** One question of the thread, as the person asked it. */
export const AskedQuestion = Schema.Struct({
  text: Schema.String,
  at: Schema.DateTimeUtc,
  outcome: AskedOutcome,
});
export type AskedQuestion = typeof AskedQuestion.Type;

/** The thread entry of a sent question, or `undefined` when it did not reach the kernel (the composer says why). */
export const askedOf = (text: string, outcome: SendOutcome): AskedQuestion | undefined => {
  switch (outcome._tag) {
    case "SentQuestion":
      return { text, at: outcome.at, outcome: AskedOutcome.Sent({ questionId: outcome.questionId }) };
    case "RefusedQuestion":
      return { text, at: outcome.at, outcome: AskedOutcome.Refused({ refusal: outcome.refusal }) };
    case "FailedQuestion":
      return undefined;
  }
};

/** A stable key per entry: the question id, or the entry's place in the append-only thread. */
export const entryKey = (entry: AskedQuestion, index: number): string =>
  entry.outcome._tag === "Sent" ? `q-${entry.outcome.questionId}` : `q-refused-${index}`;

const twoDigits = (n: number): string => (n < 10 ? `0${n}` : String(n));

const shortMonths = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/**
 * A time as the surface shows it: the employee's local `09:15`, the console's `11:52 UTC` (EXPERIENCE.md, "Formats").
 * With `day`, the day and month go first: `8 Dec, 09:41`.
 */
export const timeText = (at: DateTime.Utc, surface: AskSurface, day = false): string => {
  const date = new Date(DateTime.toEpochMillis(at));
  if (surface === "operator") {
    const hm = `${twoDigits(date.getUTCHours())}:${twoDigits(date.getUTCMinutes())} UTC`;
    return day ? `${date.getUTCDate()} ${shortMonths[date.getUTCMonth()] ?? ""}, ${hm}` : hm;
  }
  const hm = `${twoDigits(date.getHours())}:${twoDigits(date.getMinutes())}`;
  return day ? `${date.getDate()} ${shortMonths[date.getMonth()] ?? ""}, ${hm}` : hm;
};

/** `.msg-out.msg-out--text`: the question as the person typed it, with the time it was asked. */
export const QuestionMessage = <M>(h: Html.H<M>, entry: AskedQuestion, surface: AskSurface) =>
  h.p
    .class("msg-out msg-out--text")
    .children(h.span.children(entry.text), h.span.class("muted").children(timeText(entry.at, surface)));
