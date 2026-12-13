/**
 * The `AdvanceWorkingDay` handler of the Inbox (story 39, REQ-160, REQ-161, REQ-283, AD-13, AD-15, INV-4): in
 * simulation mode an operator advances the working day. The writer moves the day from N to N + 1 and returns N; the
 * handler then starts attempt 1 of `day-close@1` for N with `{ discard: true }` when every earlier day is closed, else
 * runs the catch-up for the lowest unclosed day (story 93, story 94, REQ-534), never running a close, and answers
 * `{}`. A live database is refused `ModeMismatch`, with no event, no row and no start.
 */
import type { Principal } from "@kernel/domain/api/session";
import type { AdvanceWorkingDay } from "@kernel/domain/messages/in/operatorChange";
import { Effect } from "effect";
import { advanceWorkingDay } from "../settings/workingDay.js";
import { closeAfterAdvance } from "../workflows/day-close/start.js";
import type { Accepted } from "./job.js";

/** Advances the working day, starts the close of the day that ended, and answers `{}`. */
export const acceptAdvanceWorkingDay = (message: AdvanceWorkingDay, { principal }: { readonly principal: Principal }) =>
  Effect.gen(function* () {
    const closed = yield* advanceWorkingDay({ by: principal.userId, why: message.why });
    yield* closeAfterAdvance(closed);
    const accepted: Accepted = {};
    return accepted;
  });
