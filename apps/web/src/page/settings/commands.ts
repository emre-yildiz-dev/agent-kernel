/**
 * The settings screen's one send (story 62, REQ-241, REQ-252, INV-13, INV-17, AD-13): one `OperatorChange`, a
 * `Propose` from the composer or a `Confirm` from the dialog, through `inbox.operatorChange`, and nothing else. Who
 * proposes and who confirms is the session's principal, never a payload field.
 *
 * Its body ends in one of the screen's messages for every outcome but an interrupt (`settleCommand` last). A refusal is
 * read from the decoded error's tag, never from the status: the endpoint has several 409s and 422s. `ConfirmationMissing`
 * on a `Propose` is no failure: the change is recorded and waits for a second person.
 */
import { Confirm, Propose } from "@kernel/domain/messages/in/operatorChange";
import { Effect, Schema } from "effect";
import { Command, UiSchema } from "effect/ui";
import { ApiClient } from "../../api/client.js";
import { Failure, projectFailure, settleCommand } from "../../api/failure.js";

/** Which control sent the change. */
export const Action = Schema.Literals(["propose", "confirm"]);
export type Action = typeof Action.Type;

/** Why a change was not recorded: a declared refusal, by its tag, or the send failed. Field-free (AD-18). */
export const Refusal = UiSchema.TaggedEnum({
  UnknownSetting: {},
  ValueRefused: {},
  SettingIsFixed: {},
  ModeMismatch: {},
  ChangeAlreadyApplied: {},
  ChangeNotFound: {},
  ConfirmerIsProposer: {},
  /** Any other refusal the kernel declares: the message's decode, a role, an override's. */
  Refused: {},
  NotSent: { failure: Failure },
});
export type Refusal = typeof Refusal.Type;

/** As a field record, so the page spreads them into its own message union. */
export const sendMessageFields = {
  /** Recorded. `waits`: the kernel answered `ConfirmationMissing`, so the change waits for a second person. */
  SucceededSendOperatorChange: { action: Action, waits: Schema.Boolean },
  FailedSendOperatorChange: { action: Action, refusal: Refusal },
} as const;
export const SendResult = UiSchema.TaggedEnum(sendMessageFields);
export type SendResult = typeof SendResult.Type;

const declared = new Set([
  "UnknownSetting",
  "ValueRefused",
  "SettingIsFixed",
  "ModeMismatch",
  "ChangeAlreadyApplied",
  "ChangeNotFound",
  "ConfirmerIsProposer",
]);

/** Tags the API declares on this endpoint that the screen names in one sentence. */
const otherRefusals = new Set([
  "MessageRefused",
  "RoleRefused",
  "ExampleRefused",
  "BundleValuesRefused",
  "OverrideNotEarnable",
  "OverrideStale",
  "NotBuiltYet",
]);

const tagOf = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null && typeof (error as { readonly _tag?: unknown })._tag === "string"
    ? (error as { readonly _tag: string })._tag
    : undefined;

/** The refusal an error names, by its decoded tag. */
export const refusalOf = (error: unknown): Refusal => {
  const tag = tagOf(error);
  if (tag !== undefined && declared.has(tag)) return Refusal[tag as Exclude<Refusal["_tag"], "Refused" | "NotSent">]();
  if (tag !== undefined && otherRefusals.has(tag)) return Refusal.Refused();
  return Refusal.NotSent({ failure: projectFailure(error) });
};

/** The message the screen sends: a `Propose` or a `Confirm`. */
export const ChangeMessage = Schema.Union([Propose, Confirm]);
export type ChangeMessage = typeof ChangeMessage.Type;

/** Sends one `OperatorChange`. */
export class SendOperatorChange extends Command.Service<SendOperatorChange>()(
  "@kernel/web/settings/SendOperatorChange",
  { args: { message: ChangeMessage }, success: SendResult },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient;
      return ({ message }) => {
        const action: Action = message._tag === "Propose" ? "propose" : "confirm";
        return client.inbox.operatorChange({ payload: message }).pipe(
          Effect.as(SendResult.SucceededSendOperatorChange({ action, waits: false })),
          settleCommand(
            (error) =>
              action === "propose" && tagOf(error) === "ConfirmationMissing"
                ? SendResult.SucceededSendOperatorChange({ action, waits: true })
                : SendResult.FailedSendOperatorChange({ action, refusal: refusalOf(error) }),
            () =>
              SendResult.FailedSendOperatorChange({
                action,
                refusal: Refusal.NotSent({ failure: Failure.Unexpected() }),
              }),
          ),
        );
      };
    }),
  );
}
