/**
 * The `answer` export (story 69, REQ-316, REQ-360, AD-21 rule 5, INV-24): the answer to one question, for its asker
 * only. Its params are `{ questionId }`. The builder reads the question's events from the record by its id:
 *
 * - no `QuestionReceived`, or one whose asker is not the principal: `NotVisible` (another person's question and an
 *   unknown one are the same answer);
 * - a `QuestionRefused`: `Refused` with its refusal's tag, and no row;
 * - an `AnswerRecorded`: `Answered` with its query, its rows decoded through the pack's answer row, the kernel's
 *   figures with their labels and, when recorded, the text marked as a model's interpretation;
 * - neither yet: `NotYetIssued`.
 *
 * It writes nothing and imports nothing of the Inbox, Memory or a settings writer (REQ-318).
 *
 * @module
 */
import { Db } from "@kernel/db/Db";
import { events } from "@kernel/db/schema/record";
import type { Principal } from "@kernel/domain/api/session";
import { AnswerRecorded, QuestionReceived, QuestionRefused } from "@kernel/domain/events/question";
import { QuestionId } from "@kernel/domain/ids";
import { type answerExportOf, answerRowOf } from "@kernel/domain/messages/out/exports/answer";
import type { DomainPack } from "@kernel/domain/pack";
import { and, asc, inArray, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { Pack } from "../pack.js";
import { RecordUnavailable, unavailable } from "../record/errors.js";
import type { AnswerRow } from "./catalogue.js";
import { NotVisible, NotYetIssued } from "./errors.js";

export type AnswerExport = ReturnType<typeof answerExportOf<DomainPack>>["Type"];

const decodeParams = Schema.decodeUnknownEffect(Schema.Struct({ questionId: QuestionId }));
const decodeReceived = Schema.decodeUnknownEffect(Schema.toCodecJson(QuestionReceived));
const decodeRefused = Schema.decodeUnknownEffect(Schema.toCodecJson(QuestionRefused));
const decodeAnswered = Schema.decodeUnknownEffect(Schema.toCodecJson(AnswerRecorded));

const questionTypes = ["QuestionReceived", "QuestionRefused", "AnswerRecorded"];

/** A stored payload that does not read back is `RecordUnavailable`. */
const readBack = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.mapError(effect, () => new RecordUnavailable());

/** The answer export of the question `params` names, for its asker (the Outbox checks the role). */
export const answerExport = (principal: Principal, params?: unknown) =>
  Effect.gen(function* () {
    const { questionId } = yield* Effect.mapError(decodeParams(params), () => new NotVisible());
    const db = yield* Db;
    const rows = yield* unavailable(
      db
        .select({ type: events.type, payload: events.payload })
        .from(events)
        .where(and(inArray(events.type, questionTypes), sql`${events.payload}->>'questionId' = ${questionId}`))
        .orderBy(asc(events.position)),
    );
    const receivedRow = rows.find((row) => row.type === "QuestionReceived");
    if (receivedRow === undefined) return yield* new NotVisible();
    const received = yield* readBack(decodeReceived(receivedRow.payload));
    if (received.asker !== principal.userId) return yield* new NotVisible();

    const refusedRow = rows.find((row) => row.type === "QuestionRefused");
    if (refusedRow !== undefined) {
      const refused = yield* readBack(decodeRefused(refusedRow.payload));
      const value: AnswerExport = { _tag: "answer", questionId, result: { _tag: "Refused", refusal: refused.refusal } };
      return value;
    }

    const answeredRow = rows.find((row) => row.type === "AnswerRecorded");
    if (answeredRow === undefined) return yield* new NotYetIssued();
    const answered = yield* readBack(decodeAnswered(answeredRow.payload));
    const pack = yield* Pack;
    // A documented narrowing: a pack's Schemas need no services.
    const decodeRow = Schema.decodeUnknownEffect(
      Schema.toCodecJson(answerRowOf(pack)) as unknown as Schema.ConstraintCodec<AnswerRow, unknown>,
    );
    const decodedRows = yield* Effect.forEach(answered.rows, (row) => readBack(decodeRow(row)));
    const value: AnswerExport = {
      _tag: "answer",
      questionId,
      result: {
        _tag: "Answered",
        query: answered.query,
        rows: decodedRows,
        figures: answered.figures,
        ...(answered.interpretation === undefined
          ? {}
          : { interpretation: { _tag: "ModelInterpretation", ...answered.interpretation } }),
      },
    };
    return value;
  });
