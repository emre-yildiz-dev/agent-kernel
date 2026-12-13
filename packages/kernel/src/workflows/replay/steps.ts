/**
 * The steps of `replay@1` (story 49, REQ-183 to REQ-186, REQ-287, REQ-288; AD-5, AD-10, AD-12): the student path for
 * one judged job under a named bundle version, with purpose `replay`.
 *
 *   extract/student → field-check/student → kind → triggers → decide/student → end
 *
 * A replay issues nothing and appends no walk event (`FieldChecked`, `KindDerived`, `PassedUp`, `LevelChosen`,
 * `ReasonChecked`, `DecisionIssued`, `HandedOff`) to the job: the jobs projection, the judged pool's kind, the seen rule
 * and the energy fold read those. It appends only the runs' and calls' events, through the gateway, and one keyed
 * `ReplayEnded` in `end`. The other steps therefore recompute what they decide on a rerun; their results are tags.
 * Their scoring calls are not deduplicated on an interrupt rerun (a second metered call): accepted, nothing logical is
 * appended twice.
 *
 * Every non-decision ending is `would-pass-up`: a run without a proposal, a failed field check, a scoring call that
 * fails or answers out of range, no kind, a fixed trigger, a failed reason check, an original job with no
 * `LevelChosen`. So every replay that is not refused by the gateway ends with one `ReplayEnded`.
 *
 * Fixed triggers in a replay (architecture, `replay@1`): the named version's own values; the unseen result recorded
 * for the original job (its `LevelChosen.triggers`); never the policy trigger: the job is replayed under its own
 * policy version (`policyNewer: false`).
 */
import { replayEndedOf } from "@kernel/domain/events/promotion";
import { type BundleVersionId, DistillationId, PromotionId } from "@kernel/domain/ids";
import { type DecisionFields, type DomainPack, outcomeOf } from "@kernel/domain/pack";
import { Kind } from "@kernel/domain/vocabulary";
import { Effect, Schema } from "effect";
import { Gateway } from "../../gateway/Gateway.js";
import { Memory } from "../../memory/Memory.js";
import { Record } from "../../record/Record.js";
import { chooseLevel } from "../../rules/routing.js";
import { Settings } from "../../settings/Settings.js";
import { categoryDefinition, fieldCheckDefinition, imageOf } from "../scoring.js";
import {
  appendKeyed,
  budgetLimitOf,
  findEvent,
  jobReceived,
  ownEvents,
  PackResultInvalid,
  proposedFields,
  RunNotRecorded,
  type WalkContext,
} from "../steps/context.js";
import { type DecideResult, decideStep } from "../steps/decide.js";
import { extractStep } from "../steps/extract.js";

/** The context of one replay: the walk's, with the named bundle version always set. */
export interface ReplayContext extends WalkContext {
  readonly bundleVersionId: BundleVersionId;
}

/** Who starts a replay: a promotion or a distillation, by id. */
export const ReplayCaller = Schema.Union([
  Schema.TaggedStruct("Promotion", { promotionId: PromotionId }),
  Schema.TaggedStruct("Distillation", { distillationId: DistillationId }),
]);
export type ReplayCaller = typeof ReplayCaller.Type;

/** The tag of a replay that did not reach a decision the student could issue alone. */
export const wouldPassUp = "would-pass-up";

/** A replay's result: one of the pack's outcomes, or `would-pass-up`. */
export const replayResultOf = <P extends DomainPack>(pack: P) =>
  Schema.Union([outcomeOf(pack), Schema.Literal(wouldPassUp)]);

export const fieldCheckStudentStep = "field-check/student";
export const kindStep = "kind";
export const triggersStep = "triggers";
export const endStep = "end";

/** The step names of `replay@1`, in order. Frozen with the workflow's name. */
export const replayStepNames = [
  extractStep("student"),
  fieldCheckStudentStep,
  kindStep,
  triggersStep,
  decideStep("student"),
  endStep,
] as const;

/** The field check's result: passed, or the replay would pass up. Tags only (INV-5). */
export const ReplayFieldCheckResult = Schema.Literals(["Passed", "WouldPassUp"]);
export type ReplayFieldCheckResult = typeof ReplayFieldCheckResult.Type;

/** The kind step's result: the derived kind (none when it cannot be derived), or the replay would pass up. */
export const ReplayKindResult = Schema.Union([
  Schema.TaggedStruct("Derived", { kind: Schema.optionalKey(Kind) }),
  Schema.TaggedStruct("WouldPassUp", {}),
]);
export type ReplayKindResult = typeof ReplayKindResult.Type;

/** The triggers step's result: the student decides, or the replay would pass up. */
export const ReplayRoute = Schema.Literals(["student", wouldPassUp]);
export type ReplayRoute = typeof ReplayRoute.Type;

/** What `end` is handed: the replay passed up before a decision, or the decision run's id and ending. */
export type EndInput = { readonly _tag: "WouldPassUp" } | ({ readonly _tag: "Decided" } & DecideResult);

/** The job's policy version, as `JobReceived` names it: the replay never reads the current one (REQ-287). */
const jobPolicy = (ctx: ReplayContext) =>
  Effect.gen(function* () {
    const received = yield* jobReceived(ctx);
    return yield* (yield* Settings).policyVersion(received.event.policyVersionId);
  });

/**
 * `field-check/student`: the scoring model's probabilities for the values the pack scores, then the pack's field check
 * against the threshold of the bundle version the extraction run recorded. Nothing is appended but the call's events.
 */
export const fieldCheck = (pack: DomainPack, ctx: ReplayContext) =>
  Effect.gen(function* () {
    const runEvents = yield* ownEvents(ctx, extractStep("student"));
    const started = findEvent(runEvents, "RunStarted");
    const ended = findEvent(runEvents, "RunEnded");
    if (started?.bundleVersionId === undefined || ended === undefined) return yield* new RunNotRecorded();
    if (ended.ending._tag !== "Proposed") return "WouldPassUp" as const;
    const bundleVersion = yield* (yield* Settings).bundleVersion(started.bundleVersionId);
    const scored = pack.scoredValues(ended.ending.proposal);
    const values = scored.map((value) => ({ field: value.field, text: value.text }));
    const received = yield* jobReceived(ctx);
    const answered = yield* (yield* Gateway)
      .score({
        subject: { _tag: "Job", jobId: ctx.jobId },
        step: fieldCheckStudentStep,
        purpose: ctx.purpose,
        definition: fieldCheckDefinition(scored),
        images: pack.recordImages(received.event.item).slice(0, 1),
        input: (images) => ({ image: imageOf(images), values }),
        key: { executionId: ctx.executionId, stepName: fieldCheckStudentStep },
      })
      .pipe(Effect.catchTag(["ScoringFailed", "ScoringOutputInvalid"], () => Effect.succeed(undefined)));
    const scores = scored.map((value) => ({
      field: value.field,
      probability: answered?.answers[value.field]?.probability,
    }));
    if (answered === undefined || scores.some((score) => score.probability === undefined)) {
      return "WouldPassUp" as const;
    }
    const result = pack.fieldCheck({
      scores: scores as ReadonlyArray<{ readonly field: string; readonly probability: number }>,
      values: bundleVersion.bundle.values,
    });
    return result.passed ? ("Passed" as const) : ("WouldPassUp" as const);
  });

/**
 * `kind`: the category from the scoring model, then the pack's kind function on the replay's fields under the job's
 * policy version. Returns the kind as a tag; appends no `KindDerived`.
 */
export const kind = (pack: DomainPack, ctx: ReplayContext) =>
  Effect.gen(function* () {
    const fields = yield* proposedFields(ctx, "student");
    const received = yield* jobReceived(ctx);
    const policy = yield* jobPolicy(ctx);
    const answered = yield* (yield* Gateway)
      .score({
        subject: { _tag: "Job", jobId: ctx.jobId },
        step: kindStep,
        purpose: ctx.purpose,
        definition: categoryDefinition(pack.categories),
        images: pack.recordImages(received.event.item).slice(0, 1),
        input: (images) => ({ image: imageOf(images) }),
        key: { executionId: ctx.executionId, stepName: kindStep },
      })
      .pipe(Effect.catchTag(["ScoringFailed", "ScoringOutputInvalid"], () => Effect.succeed(undefined)));
    if (answered === undefined) return { _tag: "WouldPassUp" } satisfies ReplayKindResult;
    const derived = pack.deriveKind({ fields, policy: policy.policy, category: answered.answers.category.label });
    return (
      derived.kind === undefined ? { _tag: "Derived" } : { _tag: "Derived", kind: derived.kind }
    ) satisfies ReplayKindResult;
  });

/**
 * `triggers`: the pack's fixed triggers on the replay's fields, with the named version's values, the job's policy,
 * `policyNewer: false`, and the seen result the original job recorded. The pack names no seen trigger, so the names it
 * owes to `seen` are found generically: those it fires unseen and not seen. The original is the job's `LevelChosen`
 * (only the walk appends one); none means nothing vouches for the seen key, and the replay would pass up. Reads no
 * ladder: the student is taken as earned, so only a missing kind or a fired trigger sends the replay up.
 */
export const triggers = (pack: DomainPack, ctx: ReplayContext, derivedKind: Kind | undefined) =>
  Effect.gen(function* () {
    const stored = yield* (yield* Record).eventsOfJob(ctx.jobId);
    const original = findEvent(stored, "LevelChosen");
    if (original === undefined) return wouldPassUp;
    const fields = yield* proposedFields(ctx, "student");
    const settings = yield* Settings;
    const bundle = yield* settings.bundleVersion(ctx.bundleVersionId);
    const policy = yield* jobPolicy(ctx);
    const fire = (seen: boolean) =>
      pack.fireTriggers({ fields, values: bundle.bundle.values, policy: policy.policy, seen, policyNewer: false });
    const whenSeen = fire(true);
    const unseenNames = fire(false).filter((name) => !whenSeen.includes(name));
    const seen = !original.triggers.some((name) => unseenNames.includes(name));
    const choice = chooseLevel({
      ...(derivedKind === undefined ? {} : { kind: derivedKind }),
      earned: true,
      triggers: fire(seen),
    });
    return choice.level === "teacher" ? wouldPassUp : ("student" as const);
  });

/**
 * `decide/student`: the decision run under the named bundle version, with purpose `replay`. The same input as the
 * walk's student run (the replay's fields, the job's policy version, the precedents, the budget limit) and the
 * version's stored pairs as examples. Precedents: of the memory version the named bundle version pins (INV-12), or,
 * when the caller names one, of that candidate memory version (REQ-288: the architecture's distillation replay). A run that started and never ended is resumed with what its `RunStarted` recorded.
 */
export const decide = (pack: DomainPack, ctx: ReplayContext, derivedKind: Kind | undefined) =>
  Effect.gen(function* () {
    const step = decideStep("student");
    const own = yield* ownEvents(ctx, step);
    const ended = findEvent(own, "RunEnded");
    if (ended !== undefined) return { runId: ended.runId, ending: ended.ending._tag } satisfies DecideResult;
    const started = findEvent(own, "RunStarted");
    const bundleVersionId = started?.bundleVersionId ?? ctx.bundleVersionId;
    const bundle = yield* (yield* Settings).bundleVersion(bundleVersionId);
    let input: unknown = started?.input;
    if (started === undefined) {
      const policy = yield* jobPolicy(ctx);
      const precedents = yield* (yield* Memory).precedents({
        memoryVersionId: ctx.memoryVersionId ?? bundle.bundle.memoryVersionId,
        ...(derivedKind === undefined ? {} : { kind: derivedKind }),
      });
      input = pack.decisionInput({
        jobId: ctx.jobId,
        fields: yield* proposedFields(ctx, "student"),
        policyVersionId: policy.policyVersionId,
        policy: policy.policy,
        precedents: precedents.map((p) => ({ precedentId: p.precedentId, precedent: p.precedent })),
        budgetLimit: yield* budgetLimitOf(pack.schemas.decision.name),
      });
    }
    const examples = (bundle.pairs ?? []).map((pair) => ({ input: pair.input, proposal: pair.proposal }));
    const result = yield* (yield* Gateway).run({
      identity: "decision",
      input,
      ...(examples.length === 0 ? {} : { examples }),
      level: "student",
      purpose: ctx.purpose,
      subject: { _tag: "Job", jobId: ctx.jobId },
      step,
      bundleVersionId,
      key: { executionId: ctx.executionId, stepName: step },
    });
    return { runId: result.runId, ending: result.ending._tag } satisfies DecideResult;
  });

/**
 * `end`: the pack's reason check of the decision run's proposal, then one `ReplayEnded`, keyed by (execution id,
 * `end`), so a rerun stores nothing. A passed check gives the proposal's outcome; a failed one, a run without a
 * proposal, or a replay that passed up earlier, `would-pass-up`. Returns the result the record holds.
 */
export const end = (pack: DomainPack, ctx: ReplayContext, caller: ReplayCaller, input: EndInput) =>
  Effect.gen(function* () {
    const recorded = findEvent(yield* ownEvents(ctx, endStep), "ReplayEnded");
    if (recorded !== undefined) return recorded.result as string;
    let result: string = wouldPassUp;
    if (input._tag === "Decided" && input.ending === "Proposed") {
      const ended = findEvent(yield* ownEvents(ctx, decideStep("student")), "RunEnded");
      if (ended?.ending._tag !== "Proposed") return yield* new RunNotRecorded();
      // A documented narrowing: the record decoded the proposal against the pack's decision proposal Schema.
      const proposal = ended.ending.proposal as DecisionFields;
      const checked = pack.reasonCheck({
        fields: yield* proposedFields(ctx, "student"),
        policy: (yield* jobPolicy(ctx)).policy,
        proposal,
      });
      if (checked.passed) result = proposal.outcome;
    }
    const event = yield* Schema.decodeUnknownEffect(replayEndedOf(pack))({
      _tag: "ReplayEnded",
      ...(caller._tag === "Promotion"
        ? { promotionId: caller.promotionId }
        : { distillationId: caller.distillationId }),
      jobId: ctx.jobId,
      bundleVersionId: ctx.bundleVersionId,
      result,
    }).pipe(Effect.mapError(() => new PackResultInvalid()));
    const { stored } = yield* appendKeyed(ctx, endStep, event);
    return (stored.event as { readonly result: string }).result;
  });
