/**
 * Walk step 8, `exit` (story 17, REQ-112): issues the decision of the run whose reason check passed, as
 * `DecisionIssued{outcome, reason, provisional: true, by: Run{runId, level}}`, decoded against the pack's Schema before
 * it is appended (an outcome outside the pack's set is `PackResultInvalid`). The decision has no clause field: the
 * clause is read through `by.runId`. A hand-off is not appended here: it is the reason check's, one per job.
 *
 * A job holds one outcome (story 92, REQ-518). At `exit` the only other writer is the watchdog: when its hand-off
 * committed first, the append fails `OutcomeExists` and the step ends `handed-off`, without error and without a
 * decision.
 */
import { decisionIssuedOf } from "@kernel/domain/events/walk";
import type { DecisionFields, DomainPack } from "@kernel/domain/pack";
import type { Level } from "@kernel/domain/vocabulary";
import { Effect, Schema } from "effect";
import {
  appendOutcomeKeyed,
  findEvent,
  ownEvents,
  PackResultInvalid,
  RunNotRecorded,
  type WalkContext,
} from "./context.js";
import { decideStep } from "./decide.js";

export const exitStep = "exit";

export const ExitResult = Schema.Literals(["decided", "handed-off"]);
export type ExitResult = typeof ExitResult.Type;

/** `level` is the level whose decision run passed its reason check. */
export const exit = (pack: DomainPack, ctx: WalkContext, level: Level) =>
  Effect.gen(function* () {
    if (findEvent(yield* ownEvents(ctx, exitStep), "DecisionIssued") !== undefined) return "decided" as const;
    const ended = findEvent(yield* ownEvents(ctx, decideStep(level)), "RunEnded");
    if (ended?.ending._tag !== "Proposed") return yield* new RunNotRecorded();
    const proposal = ended.ending.proposal as DecisionFields;
    const event = yield* Schema.decodeUnknownEffect(decisionIssuedOf(pack))({
      _tag: "DecisionIssued",
      jobId: ctx.jobId,
      outcome: proposal.outcome,
      reason: proposal.reason,
      provisional: true,
      by: { _tag: "Run", runId: ended.runId, level },
    }).pipe(Effect.mapError(() => new PackResultInvalid()));
    return yield* appendOutcomeKeyed(ctx, exitStep, event).pipe(
      Effect.as<ExitResult>("decided"),
      Effect.catchTag("OutcomeExists", () => Effect.succeed<ExitResult>("handed-off")),
    );
  });
