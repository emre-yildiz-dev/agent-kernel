/**
 * The `Propose` and `Confirm` handlers of the Inbox (stories 74 and 60; REQ-228, REQ-230, REQ-271, INV-3, INV-13,
 * INV-17, AD-13): an operator changes a setting by message, and a second operator confirms a change that loosens a
 * check. Who proposes and who confirms is the principal, never a payload field. The role check (operator only) and the
 * decode come before, in `Inbox.accept`.
 *
 * - `Propose`: the change is proposed and, when it loosens no check, applied, in ONE transaction: a failed apply leaves
 *   no stored proposal, so a resend is taken. A change that loosens a check is committed as proposed, never applied,
 *   and answered `ConfirmationMissing` after the commit, so the answer does not roll the proposal back. A model
 *   reference (`teacherModel`, `scoringModel`) declares no direction, so one operator applies it (AD-10).
 * - `Confirm`: the confirmation row, `OperatorChangeConfirmed` and the apply are ONE transaction: a failed apply leaves
 *   the change proposed and unconfirmed. PostgreSQL refuses a confirmer who is the proposer (`ConfirmerIsProposer`).
 */
import type { Confirm, Propose } from "@kernel/domain/messages/in/operatorChange";
import { Effect } from "effect";
import { ConfirmationMissing } from "../settings/errors.js";
import { makeOperatorChanges } from "../settings/OperatorChanges.js";
import type { HandlerContext } from "./dispatch.js";
import type { Accepted } from "./job.js";

/** Takes one `Propose`: stores the change, applies it when it loosens nothing, and answers no id. */
export const acceptOperatorChange = (message: Propose, { principal }: HandlerContext) =>
  Effect.gen(function* () {
    const store = yield* makeOperatorChanges;
    const proposed = yield* store.proposeAndApply({
      setting: message.setting,
      value: message.value,
      who: principal.userId,
      why: message.why,
    });
    if (proposed.loosens) return yield* new ConfirmationMissing();
    const accepted: Accepted = {};
    return accepted;
  });

/** Takes one `Confirm` from a second operator: confirms and applies the change, and answers no id. */
export const acceptConfirm = (message: Confirm, { principal }: HandlerContext) =>
  Effect.gen(function* () {
    const store = yield* makeOperatorChanges;
    yield* store.confirm({ changeId: message.changeId, who: principal.userId, why: message.why });
    const accepted: Accepted = {};
    return accepted;
  });
