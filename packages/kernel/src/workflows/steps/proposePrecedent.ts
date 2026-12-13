/**
 * Walk step 10, `propose-precedent` (story 57, REQ-212, REQ-213, AD-5, AD-12): after the exit of a job the teacher
 * decided, the ruling the teacher's decision proposal carries in `precedent`, if any, becomes a precedent proposal:
 * `PrecedentProposed` and a `memory.proposals` row, through `memory/proposals.ts`, under this step's logical key.
 *
 * In order: the step's own `PrecedentProposed` first (a rerun returns it); the `RunEnded` of `decide/teacher`; no
 * proposal or no `precedent` is `None`; a `precedent` that the refined `Precedent` refuses under `strict` is `Dropped`
 * (the decision stands); a job with no kind is `NoKind`; a run that is not live is `None`. A failure of the record or
 * of memory is `Unrecorded`: the step never fails the walk, whose decision is already issued.
 */
import { strict } from "@kernel/domain/decode";
import { ProposalId } from "@kernel/domain/ids";
import { Precedent } from "@kernel/domain/proposals";
import { Cause, Effect, Schema } from "effect";
import { propose } from "../../memory/proposals.js";
import { findEvent, ownEvents, type WalkContext } from "./context.js";
import { decideStep } from "./decide.js";
import { kindStep } from "./kind.js";

export const proposePrecedentStep = "propose-precedent";

/** The step's result: the proposal's id, or why there is none. Tags and ids only (INV-5). */
export const ProposePrecedentResult = Schema.TaggedUnion({
  Proposed: { proposalId: ProposalId },
  None: {},
  Dropped: {},
  NoKind: {},
  Unrecorded: {},
});
export type ProposePrecedentResult = typeof ProposePrecedentResult.Type;

const decodePrecedent = Schema.decodeUnknownOption(Precedent);

export const proposePrecedent = (ctx: WalkContext) =>
  Effect.gen(function* () {
    const own = findEvent(yield* ownEvents(ctx, proposePrecedentStep), "PrecedentProposed");
    if (own !== undefined) return { _tag: "Proposed", proposalId: own.proposalId } satisfies ProposePrecedentResult;
    const ended = findEvent(yield* ownEvents(ctx, decideStep("teacher")), "RunEnded");
    if (ended?.ending._tag !== "Proposed") return { _tag: "None" } satisfies ProposePrecedentResult;
    const raw = (ended.ending.proposal as { readonly precedent?: unknown }).precedent;
    if (raw === undefined) return { _tag: "None" } satisfies ProposePrecedentResult;
    const decoded = decodePrecedent(raw, strict);
    if (decoded._tag === "None") return { _tag: "Dropped" } satisfies ProposePrecedentResult;
    const kind = findEvent(yield* ownEvents(ctx, kindStep), "KindDerived")?.kind;
    if (kind === undefined) return { _tag: "NoKind" } satisfies ProposePrecedentResult;
    if (ctx.purpose !== "live") return { _tag: "None" } satisfies ProposePrecedentResult;
    const proposalId = yield* propose({
      jobId: ctx.jobId,
      runId: ended.runId,
      kind,
      precedent: decoded.value,
      key: { executionId: ctx.executionId, stepName: proposePrecedentStep },
    });
    return { _tag: "Proposed", proposalId } satisfies ProposePrecedentResult;
  }).pipe(
    Effect.catchCause(
      (cause): Effect.Effect<ProposePrecedentResult> =>
        Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed({ _tag: "Unrecorded" }),
    ),
  );
