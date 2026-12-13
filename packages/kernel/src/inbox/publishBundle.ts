/**
 * The `PublishBundle` handler of the Inbox (story 48, REQ-178, INV-13, INV-17): publishes the draft the message carries
 * as a new bundle version by the principal, never by a payload field, with the message's why, and answers `{}`. The role
 * check (operator only) and the decode against the pack's draft come before it, in `Inbox.accept`. Publishing changes
 * nothing live: a signed promotion does.
 */
import type { Principal } from "@kernel/domain/api/session";
import { Effect } from "effect";
import { type BundleDraft, publishBundleVersion } from "../settings/bundleVersions.js";
import type { Accepted } from "./job.js";

/** The decoded `PublishBundle` message. */
export interface PublishBundleMessage {
  readonly _tag: "PublishBundle";
  readonly bundle: BundleDraft;
  readonly why: string;
}

/** Takes one `PublishBundle`: stores the version with its change and events in one transaction, and answers no id. */
export const acceptPublishBundle = (message: PublishBundleMessage, principal: Principal) =>
  Effect.map(publishBundleVersion(message.bundle, principal.userId, message.why), (): Accepted => ({}));
