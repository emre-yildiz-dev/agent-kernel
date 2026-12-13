/**
 * The evals screen's read and its two sends (story 55, REQ-241, REQ-251, INV-11, INV-17, INV-20):
 *
 * - `EvalsQuery`: the `evals` export, tagged `RecordExports`, so a notice of the update stream, a poll, a reconnect or a
 *   sent message refetches it. Its Schema is the domain's own, the endpoint's success Schema. The version choices of the
 *   request composer come from story 62's `SettingsLogQuery` (its `bundles`), imported by the page.
 * - `RequestPromotion`: one `OperatorChange` (`RequestPromotion {bundleVersionId, why}`) and nothing else.
 * - `SignPromotion`: one `HumanVerdict` (`Review` of a student version, approved, with the why as its note) and nothing
 *   else. The reviewer is the session's principal, never a payload field (INV-11, INV-17).
 *
 * Each send ends in one message of its form for every outcome but an interrupt (`settleCommand` last): sent, refused by
 * a declared tag (read from the decoded error, never from the status: the endpoints have several 409s), or failed.
 */
import { type BundleVersionId, PromotionId } from "@kernel/domain/ids";
import { RequestPromotion as RequestPromotionMessage } from "@kernel/domain/messages/in/operatorChange";
import { EvalsExport } from "@kernel/domain/messages/out/exports/evals";
import { Cause, Effect, Option, Schema } from "effect";
import { Command, Query, UiSchema } from "effect/ui";
import { ApiClient } from "../../api/client.js";
import { Failure, projectFailure, settleCommand } from "../../api/failure.js";
import { RecordExports } from "../../refresh.js";

export { EvalsExport };
export type EvalsRow = EvalsExport["rows"][number];
export type PromotionListing = EvalsExport["promotions"][number];
export type LadderChange = NonNullable<EvalsExport["history"]>[number];
export type GoldenAgreement = NonNullable<EvalsExport["golden"]>[number];
export type BundlePublication = NonNullable<EvalsExport["versions"]>[number];

/** Every failure but an interrupt, a defect included, as a field-free `Failure`. */
const settleRead = <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, Failure, R> =>
  Effect.catchCause(self, (cause) =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.interrupt
      : Effect.fail(
          Option.match(Cause.findErrorOption(cause), { onNone: () => Failure.Unexpected(), onSome: projectFailure }),
        ),
  );

/** The evals export: rows per version and kind, promotions, the ladder's history and the golden agreement. */
export class EvalsQuery extends Query.Service<EvalsQuery>()("@kernel/web/evals/EvalsQuery", {
  success: EvalsExport,
  error: Failure,
  staleTime: "Infinity",
  tags: [RecordExports],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient;
      return () => client.recordExport.evals().pipe(settleRead);
    }),
  );
}

/**
 * Why a message was not recorded, by the kernel's declared tag: the signer published the version (INV-11), the
 * promotion no longer waits for a signature, no such promotion, a version the kernel will not promote, or another
 * declared refusal.
 */
export const Refusal = Schema.Literals(["publisher", "notAwaiting", "notFound", "valueRefused", "other"]);
export type Refusal = typeof Refusal.Type;

/** How a send ended. Field-free (AD-18). */
export const SendOutcome = UiSchema.TaggedEnum({
  Sent: {},
  Refused: { reason: Refusal },
  Failed: { failure: Failure },
});
export type SendOutcome = typeof SendOutcome.Type;

const refusals: { readonly [tag: string]: Refusal } = {
  SignerIsPublisher: "publisher",
  PromotionNotAwaitingSignature: "notAwaiting",
  PromotionNotFound: "notFound",
  ValueRefused: "valueRefused",
  // Declared on the endpoints, named in one sentence.
  MessageRefused: "other",
  RoleRefused: "other",
  NotBuiltYet: "other",
  UnknownSetting: "other",
  SettingIsFixed: "other",
  ModeMismatch: "other",
  ConfirmationMissing: "other",
};

const tagOf = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null && typeof (error as { readonly _tag?: unknown })._tag === "string"
    ? (error as { readonly _tag: string })._tag
    : undefined;

/** The outcome an error names: a declared refusal by its tag, or a failure. */
export const outcomeOf = (error: unknown): SendOutcome => {
  const tag = tagOf(error);
  const reason = tag === undefined ? undefined : refusals[tag];
  return reason === undefined
    ? SendOutcome.Failed({ failure: projectFailure(error) })
    : SendOutcome.Refused({ reason });
};

/** The request form's one message for its send. */
export const requestMessageFields = { SettledRequest: { outcome: SendOutcome } } as const;
export const RequestResult = UiSchema.TaggedEnum(requestMessageFields);

/** Sends one `RequestPromotion`: it starts the replay. */
export class RequestPromotion extends Command.Service<RequestPromotion>()("@kernel/web/evals/RequestPromotion", {
  args: { message: RequestPromotionMessage },
  success: RequestResult,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient;
      return ({ message }) =>
        client.inbox.operatorChange({ payload: message }).pipe(
          Effect.as(RequestResult.SettledRequest({ outcome: SendOutcome.Sent() })),
          settleCommand(
            (error) => RequestResult.SettledRequest({ outcome: outcomeOf(error) }),
            () => RequestResult.SettledRequest({ outcome: SendOutcome.Failed({ failure: Failure.Unexpected() }) }),
          ),
        );
    }),
  );
}

/** The sign form's one message for its send. */
export const signMessageFields = { SettledSign: { outcome: SendOutcome } } as const;
export const SignResult = UiSchema.TaggedEnum(signMessageFields);

/** Sends one `Review` of a student version: the promotion approved, with why as its note. */
export class SignPromotion extends Command.Service<SignPromotion>()("@kernel/web/evals/SignPromotion", {
  args: { promotionId: PromotionId, note: Schema.NonEmptyString },
  success: SignResult,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient;
      return ({ promotionId, note }) =>
        client.inbox
          .humanVerdict({
            payload: { _tag: "Review", subject: { _tag: "StudentVersion", promotionId }, approve: true, note },
          })
          .pipe(
            Effect.as(SignResult.SettledSign({ outcome: SendOutcome.Sent() })),
            settleCommand(
              (error) => SignResult.SettledSign({ outcome: outcomeOf(error) }),
              () => SignResult.SettledSign({ outcome: SendOutcome.Failed({ failure: Failure.Unexpected() }) }),
            ),
          );
    }),
  );
}

/** For a caller that builds a request: the version id as the message takes it. */
export const versionIdOf = (id: string): BundleVersionId => id as BundleVersionId;
