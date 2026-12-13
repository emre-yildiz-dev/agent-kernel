/**
 * The steps of `distillation@1` (story 59, REQ-219 to REQ-224, REQ-295, REQ-443, REQ-556, REQ-557; AD-4, AD-5, AD-11,
 * AD-12) and the record reads they and the Inbox share.
 *
 * A distillation's events and its distiller run carry no job, so a step reads its own events with `Db` by their
 * logical key (execution id, step name, type), as `question@1` does. Every append is keyed by the step; a rerun
 * finds its own event first and returns what it holds (INV-5). A step returns ids, counts and tags only.
 *
 * - `distil`: the distiller run at the teacher level (identity `distiller`, purpose `replay`, subject `Distillation`)
 *   on the live precedents of the kind in the base version, with the distiller's run budget. A gateway refusal before
 *   any append is `CallFailed`; an empty list of statements is `Declined`.
 * - `abandon`: `DistillationAbandoned` with the trigger of the ending that stopped the distillation.
 * - `citation-check`: `citationCheck` over the run's statements and originals; a pass mints the candidate memory
 *   version's id (once: a rerun reads it from the stored event).
 * - `cases`: up to `caseLimit` judged jobs of the kind with an issued decision, newest verdict first, as of the
 *   `DistillationStarted` position and working day, and the live bundle version.
 * - `replay/start`: starts `replay@1` per case with the candidate, never waiting (`{ discard: true }`, INV-4).
 * - `replay/check/<i>`: how many cases have no `ReplayEnded` of this distillation yet.
 * - `replayed`: `outcomeChanged` against each job's issued outcome; appends `DistillationReplayed`.
 * - `rule-review`: when nothing changed, the review by the kernel rule `replay-unchanged`, producer the distiller run.
 * - `commit`: verifies the review, then `commitMerge`; a disapproving or unfit review abandons as `review-refused`,
 *   an original no longer live as `layer-changed`.
 */
import { Db } from "@kernel/db/Db";
import { events } from "@kernel/db/schema/record";
import type { CitationChecked, DistillationAbandoned, DistillationReplayed } from "@kernel/domain/events/distillation";
import {
  BundleVersionId,
  type DistillationId,
  JobId,
  type MemoryVersionId,
  MemoryVersionId as MemoryVersionIdSchema,
  ReviewId,
} from "@kernel/domain/ids";
import type { StepName } from "@kernel/domain/vocabulary";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { Effect, Option, Schema } from "effect";
import type { WorkflowEngine } from "effect/workflow";
import { Gateway, type RunError } from "../../gateway/Gateway.js";
import { Memory } from "../../memory/Memory.js";
import { commitMerge, distillationFacts, distillerRun } from "../../memory/merges.js";
import { KernelRule, Reviews } from "../../memory/Reviews.js";
import { unavailable } from "../../record/errors.js";
import { judgedPoolAsOf } from "../../record/judgedPool.js";
import type { PackEvent } from "../../record/projection.js";
import { Record } from "../../record/Record.js";
import { Settings } from "../../settings/Settings.js";
import { budgetLimitOf } from "../steps/context.js";
import { replayUnchangedRule } from "./choices.js";
import { citationCheck, outcomeChanged } from "./rules.js";

/** The step names of `distillation@1`. Frozen with the workflow's name. */
export const distilStep = "distil";
export const abandonStep = "abandon";
export const citationCheckStep = "citation-check";
export const casesStep = "cases";
export const replayStartStep = "replay/start";
export const replayPollStep = (i: number) => `replay/poll/${i}`;
export const replayCheckStep = (i: number) => `replay/check/${i}`;
export const replayedStep = "replayed";
export const ruleReviewStep = "rule-review";
export const commitStep = "commit";

/** How the distiller run ended, as a tag: `Declined` is a proposal with no statement (REQ-557). */
export const DistilResult = Schema.Literals([
  "Proposed",
  "Declined",
  "MalformedOutput",
  "StoppedOnBudget",
  "CallFailed",
]);
export type DistilResult = typeof DistilResult.Type;

/** The trigger an ending other than a proposal abandons with. */
export const triggerOfEnding = (ending: Exclude<DistilResult, "Proposed">): DistillationAbandoned["trigger"] => {
  switch (ending) {
    case "Declined":
      return "declined";
    case "MalformedOutput":
      return "malformed-output";
    case "StoppedOnBudget":
      return "stopped-on-budget";
    case "CallFailed":
      return "call-failed";
  }
};

export const CitationResult = Schema.Literals(["Passed", "Failed"]);
export type CitationResult = typeof CitationResult.Type;

/** `cases`' result: the bundle version replayed and the jobs, ids only. */
export const CasesResult = Schema.Struct({ bundleVersionId: BundleVersionId, jobIds: Schema.Array(JobId) });
export type CasesResult = typeof CasesResult.Type;

export const ReplayedResult = Schema.Literals(["changed", "unchanged"]);
export type ReplayedResult = typeof ReplayedResult.Type;

/** The workflow's (and `commit`'s and `abandon`'s) result. */
export const DistillationEnd = Schema.Literals(["committed", "abandoned"]);
export type DistillationEnd = typeof DistillationEnd.Type;

/** Who reviews the merge: finance's principal when an outcome changed, else the kernel rule. */
export type ReviewPath = "person" | "rule";

/** The distillation has no `DistillationStarted`: the workflow was started for a distillation never started. */
export class DistillationNotStarted extends Schema.TaggedError<DistillationNotStarted>()(
  "DistillationNotStarted",
  {},
) {}

/** A step's input is missing from the record: the distiller run or the citation check an earlier step reported. */
export class DistillationStepMissing extends Schema.TaggedError<DistillationStepMissing>()(
  "DistillationStepMissing",
  {},
) {}

/** What every step of one distillation is a function of: ids only. */
export interface DistillationContext {
  readonly distillationId: DistillationId;
  readonly executionId: string;
}

/** The replay definition `distillation@1` starts: only its `execute`, with `{ discard: true }`. */
export interface DistillationReplayStarter {
  readonly execute: (
    payload: {
      readonly caller: { readonly _tag: "Distillation"; readonly distillationId: DistillationId };
      readonly jobId: JobId;
      readonly bundleVersionId: BundleVersionId;
      readonly memoryVersionId: MemoryVersionId;
    },
    options: { readonly discard: true },
  ) => Effect.Effect<string, unknown, WorkflowEngine.WorkflowEngine>;
}

// ---------------------------------------------------------------------------------------------------------------------
// Reads and appends of the step's own events.

/** The payload of the event of `type` that the step appended in this execution, if any. */
const ownPayload = (ctx: DistillationContext, stepName: StepName, type: string) =>
  unavailable(
    Effect.gen(function* () {
      const db = yield* Db;
      const rows = yield* db
        .select({ payload: events.payload })
        .from(events)
        .where(and(eq(events.executionId, ctx.executionId), eq(events.stepName, stepName), eq(events.type, type)))
        .orderBy(asc(events.position))
        .limit(1);
      return rows[0]?.payload as { readonly [key: string]: unknown } | undefined;
    }),
  );

/** Appends `event` under the step's logical key. A repeat stores nothing. */
const appendKeyed = (ctx: DistillationContext, stepName: StepName, event: unknown) =>
  Effect.gen(function* () {
    // A documented narrowing: Record validates the event against the pack's events before storing it.
    yield* (yield* Record).append({ event: event as PackEvent, key: { executionId: ctx.executionId, stepName } });
  });

/** Appends `DistillationAbandoned{trigger}` under the step's key and answers `abandoned`. */
const abandonUnder = (ctx: DistillationContext, stepName: StepName, trigger: DistillationAbandoned["trigger"]) =>
  Effect.as(
    appendKeyed(ctx, stepName, {
      _tag: "DistillationAbandoned",
      distillationId: ctx.distillationId,
      trigger,
    } satisfies DistillationAbandoned),
    "abandoned" as const,
  );

/** The distillation's `DistillationStarted`, or `DistillationNotStarted`. */
const startedOf = (ctx: DistillationContext) =>
  Effect.gen(function* () {
    const facts = yield* distillationFacts(ctx.distillationId);
    if (facts.started === undefined) return yield* new DistillationNotStarted();
    return { ...facts, started: facts.started };
  });

/** The distiller run the `distil` step recorded in this execution. */
const ownRun = (ctx: DistillationContext) =>
  Effect.gen(function* () {
    const started = yield* ownPayload(ctx, distilStep, "RunStarted");
    if (typeof started?.runId !== "string") return yield* new DistillationStepMissing();
    const run = yield* distillerRun(started.runId);
    if (Option.isNone(run)) return yield* new DistillationStepMissing();
    return run.value;
  });

/** A run's ending tag as `distil` answers it. */
const distilResultOf = (ending: string | undefined, statements: number): DistilResult => {
  switch (ending) {
    case "Proposed":
      return statements === 0 ? "Declined" : "Proposed";
    case "MalformedOutput":
    case "StoppedOnBudget":
      return ending;
    default:
      return "CallFailed";
  }
};

/**
 * A gateway refusal made before anything was appended (`RunError` other than Record's own tags) is a failed call:
 * `undefined`. Record's own tags fail the step.
 */
const refusedBeforeAppend = (error: RunError) =>
  error._tag === "EventRefused" || error._tag === "RecordUnavailable" ? Effect.fail(error) : Effect.succeed(undefined);

// ---------------------------------------------------------------------------------------------------------------------
// The steps' effects.

/** `distil`: the distiller run, once. See the module's doc. */
export const distil = (ctx: DistillationContext) =>
  Effect.gen(function* () {
    const ended = yield* ownPayload(ctx, distilStep, "RunEnded");
    if (ended !== undefined) {
      const run = yield* ownRun(ctx);
      return distilResultOf(run.ending, run.proposal?.statements.length ?? 0);
    }
    const { started } = yield* startedOf(ctx);
    const { kind, memoryVersionId } = started.event;
    const originals = yield* (yield* Memory).precedents({ memoryVersionId, kind });
    const [first, ...rest] = originals.map((p) => ({ precedentId: p.precedentId, precedent: p.precedent }));
    // Nothing to merge: no run, and the distillation declines.
    if (first === undefined) return "Declined" as const;
    const run = yield* (yield* Gateway)
      .run({
        identity: "distiller",
        level: "teacher",
        purpose: "replay",
        subject: { _tag: "Distillation", distillationId: ctx.distillationId },
        step: distilStep,
        memoryVersionId,
        key: { executionId: ctx.executionId, stepName: distilStep },
        input: { kind, precedents: [first, ...rest], budgetLimit: yield* budgetLimitOf("distiller") },
      })
      .pipe(Effect.catch(refusedBeforeAppend));
    if (run === undefined) return "CallFailed" as const;
    return distilResultOf(run.ending._tag, run.ending._tag === "Proposed" ? run.ending.proposal.statements.length : 0);
  });

/** `abandon`: `DistillationAbandoned{trigger}` under its key. */
export const abandon = (ctx: DistillationContext, trigger: DistillationAbandoned["trigger"]) =>
  abandonUnder(ctx, abandonStep, trigger);

/** `citation-check`: the check both ways (REQ-220, REQ-556); a pass names the candidate memory version. */
export const checkCitations = (ctx: DistillationContext) =>
  Effect.gen(function* () {
    const stored = yield* ownPayload(ctx, citationCheckStep, "CitationChecked");
    if (stored !== undefined) return stored.passed === true ? ("Passed" as const) : ("Failed" as const);
    const run = yield* ownRun(ctx);
    if (run.proposal === undefined) return yield* new DistillationStepMissing();
    const passed = citationCheck(run.proposal, run.precedentIds);
    const event: CitationChecked = {
      _tag: "CitationChecked",
      distillationId: ctx.distillationId,
      runId: run.runId,
      passed,
      ...(passed ? { candidateMemoryVersionId: MemoryVersionIdSchema.make(Bun.randomUUIDv7()) } : {}),
    };
    yield* appendKeyed(ctx, citationCheckStep, event);
    return passed ? ("Passed" as const) : ("Failed" as const);
  });

/**
 * `cases`: the judged pool of the kind as of the `DistillationStarted` (its record position and working day, the
 * current rolling window), the jobs with an issued decision, newest verdict first, at most `caseLimit`; and the live
 * bundle version, which the replays run under.
 */
export const cases = (ctx: DistillationContext, caseLimit: number) =>
  Effect.gen(function* () {
    const { started } = yield* startedOf(ctx);
    const settings = yield* Settings;
    const { rollingWindowDays } = yield* settings.values;
    const pool = yield* judgedPoolAsOf({
      asOf: started.workingDay,
      windowDays: rollingWindowDays,
      upToPosition: started.position,
    });
    const jobIds = pool
      .filter((row) => row.kind === started.event.kind && row.outcome !== null)
      .slice(0, caseLimit)
      .map((row) => row.jobId);
    const live = yield* settings.liveBundle;
    return { bundleVersionId: live.bundleVersionId, jobIds } satisfies CasesResult;
  });

/** The candidate memory version the passed citation check named. */
const candidateOf = (ctx: DistillationContext) =>
  Effect.gen(function* () {
    const stored = yield* ownPayload(ctx, citationCheckStep, "CitationChecked");
    if (typeof stored?.candidateMemoryVersionId !== "string") return yield* new DistillationStepMissing();
    return MemoryVersionIdSchema.make(stored.candidateMemoryVersionId);
  });

/** `replay/start`: one replay per case against the candidate, never waiting (INV-4). Returns how many it started. */
export const startReplays = (replay: DistillationReplayStarter, ctx: DistillationContext, chosen: CasesResult) =>
  Effect.gen(function* () {
    const memoryVersionId = yield* candidateOf(ctx);
    const caller = { _tag: "Distillation", distillationId: ctx.distillationId } as const;
    for (const jobId of chosen.jobIds) {
      yield* replay.execute(
        { caller, jobId, bundleVersionId: chosen.bundleVersionId, memoryVersionId },
        { discard: true },
      );
    }
    return chosen.jobIds.length;
  });

/** This distillation's replay results per job: the first `ReplayEnded` of each. */
const replayResults = (ctx: DistillationContext, jobIds: ReadonlyArray<string>) =>
  unavailable(
    Effect.gen(function* () {
      const results = new Map<string, string>();
      if (jobIds.length === 0) return results;
      const db = yield* Db;
      const rows = yield* db
        .select({ payload: events.payload })
        .from(events)
        .where(
          and(
            eq(events.type, "ReplayEnded"),
            inArray(events.jobId, [...jobIds]),
            sql`${events.payload}->>'distillationId' = ${ctx.distillationId}`,
          ),
        )
        .orderBy(asc(events.position));
      for (const row of rows) {
        const payload = row.payload as { readonly jobId?: unknown; readonly result?: unknown };
        const jobId = String(payload.jobId);
        if (!results.has(jobId)) results.set(jobId, String(payload.result));
      }
      return results;
    }),
  );

/** `replay/check/<i>`: how many cases still have no result. */
export const missingReplays = (ctx: DistillationContext, chosen: CasesResult) =>
  Effect.map(
    replayResults(ctx, chosen.jobIds),
    (results) => chosen.jobIds.filter((jobId) => !results.has(jobId)).length,
  );

/** Each job's issued outcome: its `DecisionIssued.outcome`. */
const issuedOutcomes = (jobIds: ReadonlyArray<string>) =>
  unavailable(
    Effect.gen(function* () {
      const issued = new Map<string, string>();
      if (jobIds.length === 0) return issued;
      const db = yield* Db;
      const rows = yield* db
        .select({ jobId: events.jobId, payload: events.payload })
        .from(events)
        .where(and(eq(events.type, "DecisionIssued"), inArray(events.jobId, [...jobIds])));
      for (const row of rows) {
        const outcome = (row.payload as { readonly outcome?: unknown }).outcome;
        if (row.jobId !== null && typeof outcome === "string") issued.set(row.jobId, outcome);
      }
      return issued;
    }),
  );

/** `replayed`: whether any replayed outcome changed (REQ-222); appends `DistillationReplayed`. */
export const replayed = (ctx: DistillationContext, chosen: CasesResult) =>
  Effect.gen(function* () {
    const stored = yield* ownPayload(ctx, replayedStep, "DistillationReplayed");
    if (stored !== undefined) return stored.outcomeChanged === true ? ("changed" as const) : ("unchanged" as const);
    const candidateMemoryVersionId = yield* candidateOf(ctx);
    const change = outcomeChanged(
      chosen.jobIds,
      yield* replayResults(ctx, chosen.jobIds),
      yield* issuedOutcomes(chosen.jobIds),
    );
    const event: DistillationReplayed = {
      _tag: "DistillationReplayed",
      distillationId: ctx.distillationId,
      candidateMemoryVersionId,
      outcomeChanged: change.outcomeChanged,
      cases: change.cases,
      changedCases: change.changedCases,
    };
    yield* appendKeyed(ctx, replayedStep, event);
    return change.outcomeChanged ? ("changed" as const) : ("unchanged" as const);
  });

const replayUnchanged = KernelRule.make(replayUnchangedRule);

/** `rule-review`: the approving review by the kernel rule `replay-unchanged`, producer the distiller run (AD-11). */
export const ruleReview = (ctx: DistillationContext) =>
  Effect.gen(function* () {
    const run = yield* ownRun(ctx);
    const reviewId = yield* (yield* Reviews).record({
      review: { _tag: "Review", subject: { _tag: "Merge", distillationId: ctx.distillationId }, approve: true },
      producer: { _tag: "Run", runId: run.runId },
      by: replayUnchanged,
      key: { executionId: ctx.executionId, stepName: ruleReviewStep },
    });
    return reviewId as string;
  });

/**
 * `commit`: loads the review the path names and verifies it: it exists, approves, has subject `Merge` with this
 * distillation's id, the distiller run as producer, and as reviewer a person (an outcome changed) or the rule
 * `replay-unchanged` (none changed). Otherwise `DistillationAbandoned{review-refused}`. Then `commitMerge`; an original
 * no longer live is `DistillationAbandoned{layer-changed}`. A rerun finds its own event.
 */
export const commit = (ctx: DistillationContext, reviewId: string, path: ReviewPath) =>
  Effect.gen(function* () {
    if ((yield* ownPayload(ctx, commitStep, "MergeCommitted")) !== undefined) return "committed" as const;
    if ((yield* ownPayload(ctx, commitStep, "DistillationAbandoned")) !== undefined) return "abandoned" as const;
    const run = yield* ownRun(ctx);
    const id = ReviewId.make(reviewId);
    const review = Option.getOrUndefined(yield* (yield* Reviews).byId(id));
    const byWhom =
      review === undefined
        ? false
        : path === "person"
          ? review.reviewer._tag === "User"
          : review.reviewer._tag === "Rule" && review.reviewer.rule === replayUnchangedRule;
    if (
      review === undefined ||
      !review.approve ||
      !byWhom ||
      review.subject._tag !== "Merge" ||
      review.subject.distillationId !== ctx.distillationId ||
      review.producer._tag !== "Run" ||
      review.producer.runId !== run.runId
    ) {
      return yield* abandonUnder(ctx, commitStep, "review-refused");
    }
    const committed = yield* commitMerge({
      distillationId: ctx.distillationId,
      reviewId: id,
      key: { executionId: ctx.executionId, stepName: commitStep },
    }).pipe(
      Effect.map(() => "committed" as const),
      Effect.catchTag("LayerChanged", () => abandonUnder(ctx, commitStep, "layer-changed")),
    );
    return committed;
  });

// ---------------------------------------------------------------------------------------------------------------------
// Reads shared with the Inbox and the export.

/**
 * Whether the distillation waits for a person's review of its merge: an outcome changed on replay, it has neither
 * committed nor been abandoned. A review already stored is the Inbox's own check.
 */
export const awaitsMergeReview = (facts: {
  readonly replayed?: DistillationReplayed;
  readonly committed?: unknown;
  readonly abandoned?: unknown;
}) => facts.replayed?.outcomeChanged === true && facts.committed === undefined && facts.abandoned === undefined;
