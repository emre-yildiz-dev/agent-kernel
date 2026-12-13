/**
 * The Inbox's handler table (story 22, REQ-124, AD-3): for each of the eleven variants, the message it belongs to (its
 * endpoint) and its handler. One line per entry. A variant with no handler yet is refused as `NotBuiltYet`; the story
 * that builds it replaces its line. Who may send each variant is `roles.ts` (story 74, AD-17).
 */
import type { Principal } from "@kernel/domain/api/session";
import type { Effect } from "effect";
import { acceptAdvanceWorkingDay } from "./advanceWorkingDay.js";
import { type Accepted, acceptJob, type JobMessage, type WalkDefinition } from "./job.js";
import { acceptOperatorChange } from "./operatorChange.js";
import { acceptConfirmOrOverride, acceptOverride } from "./override.js";
import { acceptPolicyVersion, type PolicyVersionMessage } from "./policyVersion.js";
import { acceptRequestPromotion } from "./promotion.js";
import { acceptPublishBundle, type PublishBundleMessage } from "./publishBundle.js";
import { acceptQuestion, type QuestionMessage } from "./question.js";
import { acceptReview } from "./review.js";
import { acceptVerdict } from "./verdict.js";

/** The five in messages (AD-3). */
export type MessageName = "Job" | "HumanVerdict" | "PolicyVersion" | "Question" | "OperatorChange";

/** The tags of the in messages' variants: `inMessageOf(pack)` decodes to one of these. */
export type VariantTag =
  | "Job"
  | "FinanceVerdict"
  | "Review"
  | "Override"
  | "PolicyVersion"
  | "Question"
  | "Propose"
  | "Confirm"
  | "PublishBundle"
  | "RequestPromotion"
  | "AdvanceWorkingDay";

/** What a handler is handed besides the message: the principal from the session, and the walk to start. */
export interface HandlerContext {
  readonly principal: Principal;
  readonly walk: WalkDefinition;
}

/** One variant's line: its message, which names its endpoint, and its handler. */
export interface Entry {
  readonly message: MessageName;
  // biome-ignore lint/suspicious/noExplicitAny: each handler states its own services and errors; `Inbox.ts` names them
  readonly handle: (message: any, context: HandlerContext) => Effect.Effect<Accepted, any, any>;
}

const handled = <M extends MessageName, A, E, R>(
  message: M,
  // biome-ignore lint/suspicious/noExplicitAny: the decoded variant, narrowed by the handler itself
  handle: (message: any, context: HandlerContext) => Effect.Effect<A, E, R>,
) => ({ message, handle }) as const;

/** The handler of each variant. */
export const handlers = {
  Job: handled("Job", (message: JobMessage, { principal, walk }) => acceptJob(walk)(message, principal)),
  FinanceVerdict: handled("HumanVerdict", acceptVerdict),
  Review: handled("HumanVerdict", acceptReview),
  Override: handled("HumanVerdict", acceptOverride),
  PolicyVersion: handled("PolicyVersion", (message: PolicyVersionMessage, { principal }) =>
    acceptPolicyVersion(message, principal),
  ),
  Question: handled("Question", (message: QuestionMessage, { principal }) => acceptQuestion(message, principal)),
  Propose: handled("OperatorChange", acceptOperatorChange),
  Confirm: handled("OperatorChange", acceptConfirmOrOverride),
  PublishBundle: handled("OperatorChange", (message: PublishBundleMessage, { principal }) =>
    acceptPublishBundle(message, principal),
  ),
  RequestPromotion: handled("OperatorChange", acceptRequestPromotion),
  AdvanceWorkingDay: handled("OperatorChange", acceptAdvanceWorkingDay),
} satisfies { readonly [V in VariantTag]: Entry };
