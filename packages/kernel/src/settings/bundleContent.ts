/**
 * A bundle version's stored content (story 48, REQ-507, AD-11, AD-5 rule 2): the draft an operator published, and the
 * examples resolved once into pairs. A pair is the input the decision run was handed, as its `RunStarted` recorded it,
 * and the proposal its `RunEnded` holds: the issued decision with its reason. The pairs sit in `content` under `pairs`;
 * `bundleDraftOf` drops the key, so the draft and `BundleVersionPublished` are unchanged. The bootstrap's version has
 * none. A run reads its examples from the version, never from the record.
 */
import { JobId } from "@kernel/domain/ids";
import { bundleDraftOf } from "@kernel/domain/messages/in/operatorChange";
import type { DomainPack, PackDecisionInput, PackRuling } from "@kernel/domain/pack";
import { Schema } from "effect";
import type { StoredEvent } from "../record/projection.js";
import { ExampleRefused } from "./errors.js";

/** One example resolved at publication: the job, the decision run's recorded input and its proposal. */
export interface ExamplePair<P extends DomainPack = DomainPack> {
  readonly jobId: JobId;
  readonly input: PackDecisionInput<P["schemas"]>;
  readonly proposal: PackRuling<P["schemas"]>;
}

/** A pair's Schema, with the pack's decision input and proposal. */
export const examplePairOf = <P extends DomainPack>(pack: P) =>
  Schema.Struct({ jobId: JobId, input: pack.schemas.decision.input, proposal: pack.schemas.decision.proposal });

/** The pairs of a version as stored. */
export const examplePairsOf = <P extends DomainPack>(pack: P) => Schema.Array(examplePairOf(pack));

/** A version's content: the draft's fields, and the pairs when the version was published with them. */
export const bundleContentOf = <P extends DomainPack>(pack: P) =>
  Schema.Struct({ ...bundleDraftOf(pack).fields, pairs: Schema.optionalKey(examplePairsOf(pack)) });

const field = (value: unknown, name: string): unknown =>
  typeof value === "object" && value !== null ? (value as { readonly [key: string]: unknown })[name] : undefined;

const last = (stored: ReadonlyArray<StoredEvent>, type: string) => stored.filter((s) => s.type === type).at(-1)?.event;

/**
 * Resolves one example from its job's events into a pair, or refuses it. Admitted only when the job's last
 * `DecisionIssued` was issued by a run of the pack's decision identity that ended `Proposed`, its outcome is the
 * example's answer, the job's last `VerdictReceived` agrees with it, and no `DecisionReversed` exists. A rule-issued,
 * handed-off, unjudged or overturned job is refused.
 */
export const resolvePair = <P extends DomainPack>(
  pack: P,
  example: { readonly jobId: JobId; readonly answer: string },
  stored: ReadonlyArray<StoredEvent>,
): ExamplePair<P> | ExampleRefused => {
  const issued = last(stored, "DecisionIssued");
  if (issued === undefined || field(issued, "outcome") !== example.answer) return new ExampleRefused();
  const by = field(issued, "by");
  if (field(by, "_tag") !== "Run") return new ExampleRefused();
  const runId = field(by, "runId");
  if (stored.some((s) => s.type === "DecisionReversed")) return new ExampleRefused();
  const verdict = last(stored, "VerdictReceived");
  if (verdict === undefined || field(verdict, "verdict") !== example.answer) return new ExampleRefused();
  const decider = pack.schemas.decision.name;
  const ofRun = (type: string) =>
    stored.find((s) => s.type === type && field(s.event, "runId") === runId && field(s.event, "identity") === decider)
      ?.event;
  const started = ofRun("RunStarted");
  const ending = field(ofRun("RunEnded"), "ending");
  if (started === undefined || field(ending, "_tag") !== "Proposed") return new ExampleRefused();
  return {
    jobId: example.jobId,
    input: field(started, "input") as PackDecisionInput<P["schemas"]>,
    proposal: field(ending, "proposal") as PackRuling<P["schemas"]>,
  };
};
