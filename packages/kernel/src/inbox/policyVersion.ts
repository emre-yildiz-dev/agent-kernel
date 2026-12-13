/**
 * The `PolicyVersion` handler of the Inbox (story 36, REQ-158, INV-3, INV-17): stores the policy the message carries
 * as a new policy version sent by the principal, never by a payload field, and answers `{}`. The role check (operator
 * only) and the decode against the pack's policy Schema come before it, in `Inbox.accept`.
 */
import type { Principal } from "@kernel/domain/api/session";
import { Effect } from "effect";
import { storePolicyVersion } from "../settings/policyVersions.js";
import type { Accepted } from "./job.js";

/** The decoded `PolicyVersion` message: its policy as the pack's `policy` Schema types it. */
export interface PolicyVersionMessage {
  readonly _tag: "PolicyVersion";
  readonly policy: unknown;
}

/** Takes one `PolicyVersion`: stores it with its event in one transaction, and answers no id. */
export const acceptPolicyVersion = (message: PolicyVersionMessage, principal: Principal) =>
  Effect.map(storePolicyVersion(message.policy, principal.userId), (): Accepted => ({}));
