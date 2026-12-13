/**
 * Policy events (story 4; written by story 36).
 */
import { Schema } from "effect";
import { PolicyVersionId } from "../ids.js";
import type { DomainPack } from "../pack.js";
import { Actor } from "../vocabulary.js";

export const policyVersionStoredOf = <P extends DomainPack>(pack: P) => {
  const policy: P["schemas"]["policy"] = pack.schemas.policy;
  return Schema.TaggedStruct("PolicyVersionStored", { policyVersionId: PolicyVersionId, by: Actor, policy });
};

export const policyEventsOf = <P extends DomainPack>(pack: P) => [policyVersionStoredOf(pack)] as const;
