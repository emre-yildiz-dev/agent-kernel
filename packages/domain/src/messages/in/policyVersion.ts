/**
 * The `PolicyVersion` in message (story 4): a new policy, as the pack's `policy` Schema types it. Operator only.
 */
import { Schema } from "effect";
import type { DomainPack } from "../../pack.js";

export const policyVersionOf = <P extends DomainPack>(pack: P) => {
  const policy: P["schemas"]["policy"] = pack.schemas.policy;
  return Schema.TaggedStruct("PolicyVersion", { policy });
};
