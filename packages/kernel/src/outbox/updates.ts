/**
 * The `updates` export (story 25, REQ-135, REQ-529, REQ-530, AD-16, AD-20): one notice per appended event, ids only,
 * for a principal who may hear of it. Its params are the payload of Record's notification (`{ eventId, jobId? }`, as
 * JSON); the builder reads the event by its id and asks the principal's role whether it hears of it:
 *
 * - an employee: what its exports show of its own jobs (the job's `submitter`): `JobReceived`, `DecisionIssued`,
 *   `HandedOff`; and of its own questions (story 69): `QuestionReceived` naming it as `asker`, then the question's
 *   `QuestionRefused` or `AnswerRecorded`, each with the question as subject;
 * - finance (blind, AD-16): a queue draw, a day's close (`DayClosed`, story 94: the export's `closedThrough` moved,
 *   by its event id only), its own verdict, and a precedent proposal that awaits its review. Never an
 *   event that tells whether or how a job was decided, so never `DecisionIssued`, `DecisionReversed` or a step of the
 *   walk. A proposal's notice carries its event id only, never the job it was proposed from: that job may sit in
 *   finance's queue unjudged (REQ-530);
 * - an operator: every event.
 *
 * Anything else, and params that do not decode or name no stored event, is `NotVisible`; the server drops it.
 */
import { Db } from "@kernel/db/Db";
import { jobs } from "@kernel/db/schema/projection";
import { events } from "@kernel/db/schema/record";
import type { Principal } from "@kernel/domain/api/session";
import { EventId, JobId, QuestionId } from "@kernel/domain/ids";
import type { UpdateNotice } from "@kernel/domain/messages/out/exports/updates";
import type { Role } from "@kernel/domain/vocabulary";
import { and, eq, sql } from "drizzle-orm";
import { Effect, Exit, Schema } from "effect";
import { type RecordUnavailable, unavailable } from "../record/errors.js";
import { NotVisible } from "./errors.js";

/** Record's notification payload: the appended event's id, and its job's when it has one. */
const Notification = Schema.fromJsonString(Schema.Struct({ eventId: EventId, jobId: Schema.optionalKey(JobId) }));
const decodeNotification = Schema.decodeUnknownEffect(Notification);
const decodeQuestionId = Schema.decodeUnknownExit(QuestionId);

/** The stored event a notice is about, as the rules read it. */
export interface Announced {
  readonly id: EventId;
  readonly type: string;
  readonly jobId: JobId | null;
  readonly payload: { readonly [key: string]: unknown };
}

/**
 * Whether a principal hears of an event: not at all, with the event's subject (its job or question), or by its event
 * id only. A rule may read the database (the job's submitter).
 */
export type Heard = "no" | "with-subject" | "event-only";
type Rule = (event: Announced, principal: Principal) => Effect.Effect<Heard, RecordUnavailable, Db>;

const heardIf = (heard: boolean): Heard => (heard ? "with-subject" : "no");

/**
 * Whether the job is one `principal` submitted. A read that fails is `RecordUnavailable`, never "not heard": the
 * server ends the stream on it, so a store failure never drops notices silently (story 25 follow-up).
 */
const ownJob: Rule = (event, principal) =>
  event.jobId === null
    ? Effect.succeed<Heard>("no")
    : unavailable(
        Effect.gen(function* () {
          const db = yield* Db;
          const rows = yield* db
            .select({ jobId: jobs.jobId })
            .from(jobs)
            .where(and(eq(jobs.jobId, event.jobId as string), eq(jobs.submitterId, principal.userId)))
            .limit(1);
          return heardIf(rows.length > 0);
        }),
      );

/** Whether `principal` asked the question the event's `QuestionReceived` names (story 69). */
const askedHere: Rule = (event, principal) => Effect.succeed(heardIf(event.payload.asker === principal.userId));

/**
 * Whether `principal` asked the question this answer event (`QuestionRefused`, `AnswerRecorded`) is about: the asker of
 * the question's `QuestionReceived`. A read that fails is `RecordUnavailable`, as for a job.
 */
const ownQuestion: Rule = (event, principal) => {
  const questionId = decodeQuestionId(event.payload.questionId);
  if (Exit.isFailure(questionId)) return Effect.succeed<Heard>("no");
  return unavailable(
    Effect.gen(function* () {
      const db = yield* Db;
      const rows = yield* db
        .select({ id: events.id })
        .from(events)
        .where(
          and(
            eq(events.type, "QuestionReceived"),
            sql`${events.payload}->>'questionId' = ${questionId.value}`,
            sql`${events.payload}->>'asker' = ${principal.userId}`,
          ),
        )
        .limit(1);
      return heardIf(rows.length > 0);
    }),
  );
};

/**
 * What an employee hears of, by event type (REQ-529): only what its own exports show of its own jobs (the jobs
 * export, the decision, the hand-off) and of its own questions (the answer export, story 69). Never a step, a run, a
 * verdict, a reversal or a proposal.
 */
const employeeHears: { readonly [type: string]: Rule } = {
  JobReceived: ownJob,
  DecisionIssued: ownJob,
  HandedOff: ownJob,
  QuestionReceived: askedHere,
  QuestionRefused: ownQuestion,
  AnswerRecorded: ownQuestion,
};

/**
 * What finance hears of, by event type (AD-16, AD-20). A proposal that awaits its review is one line each: a
 * precedent (story 57) here, a merge with story 59. A type not named here (`ReviewRecorded`, `PrecedentCommitted`,
 * every decision and step) is never heard.
 */
const financeHears: { readonly [type: string]: Rule } = {
  QueueDrawn: () => Effect.succeed("with-subject"),
  // Story 94, REQ-547: the day's close completed; the export's `closedThrough` moved. A day number, no job.
  DayClosed: () => Effect.succeed("event-only"),
  VerdictReceived: (event, principal) => Effect.succeed(heardIf(event.payload.judge === principal.userId)),
  PrecedentProposed: () => Effect.succeed("event-only"),
};

/** Each role's rule. */
const hears: { readonly [R in Role]: Rule } = {
  employee: (event, principal) => employeeHears[event.type]?.(event, principal) ?? Effect.succeed("no"),
  finance: (event, principal) => financeHears[event.type]?.(event, principal) ?? Effect.succeed("no"),
  operator: () => Effect.succeed("with-subject"),
};

/** Whether `principal` hears of `event`, and how: its role's rule (exported for the per-type test of REQ-529). */
export const hearsOf = (event: Announced, principal: Principal) => hears[principal.role](event, principal);

/** The event a notification names, or `NotVisible` when no stored event has that id. */
const announced = (eventId: EventId) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const rows = yield* unavailable(
      db
        .select({ id: events.id, type: events.type, jobId: events.jobId, payload: events.payload })
        .from(events)
        .where(eq(events.id, eventId))
        .limit(1),
    );
    const row = rows[0];
    if (row === undefined) return yield* new NotVisible();
    const event: Announced = {
      id: eventId,
      type: row.type,
      jobId: row.jobId === null ? null : JobId.make(row.jobId),
      payload: (row.payload ?? {}) as Announced["payload"],
    };
    return event;
  });

/** The notice's subject: the job, else the question the event names; none for an event of neither. */
const subjectOf = (event: Announced): UpdateNotice["subject"] => {
  if (event.jobId !== null) return { _tag: "Job", jobId: event.jobId };
  const question = decodeQuestionId(event.payload.questionId);
  return Exit.isSuccess(question) ? { _tag: "Question", questionId: question.value } : undefined;
};

/** The `updates` notice for the notification `params` carries, if `principal` hears of its event. */
export const updatesExport = (principal: Principal, params?: unknown) =>
  Effect.gen(function* () {
    const { eventId } = yield* Effect.mapError(decodeNotification(params), () => new NotVisible());
    const event = yield* announced(eventId);
    const heard = yield* hears[principal.role](event, principal);
    if (heard === "no") return yield* new NotVisible();
    const subject = heard === "with-subject" ? subjectOf(event) : undefined;
    const value: UpdateNotice =
      subject === undefined ? { _tag: "updates", eventId } : { _tag: "updates", eventId, subject };
    return value;
  });
