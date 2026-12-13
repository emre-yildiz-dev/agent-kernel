/**
 * Verdict events (story 4; written by story 40). The judge is the principal that sent the verdict.
 */
import { Schema } from "effect";
import { JobId, UserId } from "../ids.js";
import { type DomainPack, outcomeOf } from "../pack.js";

export const verdictReceivedOf = <P extends DomainPack>(pack: P) => {
  const form: P["schemas"]["verdictForm"] = pack.schemas.verdictForm;
  return Schema.TaggedStruct("VerdictReceived", { jobId: JobId, judge: UserId, verdict: outcomeOf(pack), form });
};

/** The verdict disagreed with the issued decision. */
export const decisionReversedOf = <P extends DomainPack>(pack: P) =>
  Schema.TaggedStruct("DecisionReversed", {
    jobId: JobId,
    issued: outcomeOf(pack),
    judged: outcomeOf(pack),
  });

export const verdictEventsOf = <P extends DomainPack>(pack: P) =>
  [verdictReceivedOf(pack), decisionReversedOf(pack)] as const;
