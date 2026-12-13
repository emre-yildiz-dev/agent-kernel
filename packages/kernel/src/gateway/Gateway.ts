/**
 * The model gateway (story 14, AD-7, AD-9, AD-10, AD-18, AD-22): the only caller of a model. It names a level, never a
 * model id, and records every call before and after the provider answers.
 *
 * - `run`: one language-model run of one identity. It renders the prompt through the pack or `packages/agents`, appends
 *   `RunStarted`, makes its metered calls, appends `RunEnded` (`Proposed`, `StoppedOnBudget`, `MalformedOutput` or
 *   `CallFailed`).
 * - `score`: one scoring-model call through `DecisionModel.decideSettled`. Call events only: a scoring call is no run.
 *
 * The budget (story 15, AD-8): a run reads its limit in its input's `budgetLimit`. Before the call, a prompt whose
 * estimated input cost alone exceeds the limit is refused as an `over-budget` call and the run ends
 * `StoppedOnBudget`; otherwise each attempt's provider layer is handed the output cap the remainder buys. Every
 * provider invocation runs under the level's timeout. A transient failure is retried up to `transientRetries` times
 * with backoff, each attempt its own metered call. After the calls, a run whose metered spend exceeds its limit ends
 * `StoppedOnBudget` with its proposal discarded, and `kernel_budget_stops_total` counts it.
 *
 * Around each provider call: `ModelCallStarted` before the provider is called, then `ModelCallMetered` (usage labelled,
 * cost converted through the price list) or `ModelCallFailed` (a closed failure literal), then the counters. A failure
 * is sealed inside the `gateway.call` span, so its reason is a counter label and a span attribute and nothing of it
 * leaves the gateway. Every refusal (scripted reference in live mode, no provider, no instructions, a missing image)
 * happens before the first append. An interrupt between `ModelCallStarted` and the answer leaves no end event: end
 * events are appended only on success or failure, and an interrupts-only cause is re-raised untouched.
 *
 * The daily cap (story 27, REQ-147): before each attempt to a non-scripted provider, the gateway sums the day's real
 * spend from the record (`dailyCap.ts`). At the cap the attempt is `ModelCallStarted` then
 * `ModelCallFailed{daily-cap}`, with no provider request and no retry: a run ends `CallFailed`, a scoring call fails
 * `ScoringFailed`.
 */

import * as Interpreting from "@kernel/agents/analyst/interpreting";
import * as Planning from "@kernel/agents/analyst/planning";
import * as Distiller from "@kernel/agents/distiller";
import { Db } from "@kernel/db/Db";
import { strict } from "@kernel/domain/decode";
import type { ModelCallFailed, Subject } from "@kernel/domain/events/runs";
import {
  type BundleVersionId,
  CallId,
  type ImageId,
  type JobId,
  type MemoryVersionId,
  RunId,
} from "@kernel/domain/ids";
import type { Mode } from "@kernel/domain/messages/out/exports/session";
import type {
  DomainPack,
  PackDecisionInput,
  PackExtractionInput,
  PackFields,
  PackRuling,
  PromptBundle,
  PromptImage,
} from "@kernel/domain/pack";
import type { Level, ModelReference, Provider, Purpose, StepName } from "@kernel/domain/vocabulary";
import { seal } from "@kernel/durable/seal";
import { budgetStopsTotal, callsTotal, costMicroUsdTotal, tokensTotal } from "@kernel/observability/metrics/kernel";
import { Cause, Context, DateTime, Effect, Layer, Metric, Option, Result, Schema } from "effect";
import { AiError, type Decision, DecisionModel, LanguageModel, type Prompt, type Response, Telemetry } from "effect/ai";
import { Pack } from "../pack.js";
import type { EventRefused, RecordUnavailable } from "../record/errors.js";
import type { PackEvent } from "../record/projection.js";
import { type LogicalKey, Record as RecordService } from "../record/Record.js";
import { type BundleVersionNotFound, type ModelReferences, Settings } from "../settings/Settings.js";
import { backoffOf, estimatedInputCost, limitOf, outputCapOf, promptTokensOf } from "./budget.js";
import { reachedCap, spentToday } from "./dailyCap.js";
import {
  BudgetLimitMissing,
  ImageMissing,
  InstructionsMissing,
  ProviderFailed,
  type ProviderUnavailable,
  ScoringFailed,
  ScoringOutputInvalid,
  ScriptedInLive,
} from "./errors.js";
import { failureDetailsOf, failureOfCause, isMalformedOutput, type MeteredUsage, usageOf } from "./meter.js";
import { convert, type PriceList, PriceLists } from "./priceList.js";
import {
  type CallLimits,
  type ProviderLayer,
  type ProviderOverrides,
  providerCodecs,
  providerRegistry,
} from "./providers.js";

// ── Requests and results ────────────────────────────────────────────

/** The identities a run can serve: the pack's two, and the shared distiller and analyst (planning, interpreting). */
export type RunIdentity = "extraction" | "decision" | "distiller" | "planning" | "interpreting";

/** Each identity's recorded input. */
export interface RunInputs<P extends DomainPack> {
  readonly extraction: PackExtractionInput<P["schemas"]>;
  readonly decision: PackDecisionInput<P["schemas"]>;
  readonly distiller: Distiller.Input;
  readonly planning: Planning.Input;
  readonly interpreting: Interpreting.Input;
}

/** Each identity's proposal. */
export interface RunProposals<P extends DomainPack> {
  readonly extraction: PackFields<P["schemas"]>;
  readonly decision: PackRuling<P["schemas"]>;
  readonly distiller: Distiller.Proposal;
  readonly planning: Planning.Proposal;
  readonly interpreting: Interpreting.Proposal;
}

export interface RunRequestBase {
  readonly level: Level;
  readonly purpose: Purpose;
  readonly subject: Subject;
  readonly step: StepName;
  /** The bundle version whose instructions (and, at the student level, model) serve the run. Default: the live one. */
  readonly bundleVersionId?: BundleVersionId;
  /** The execution and step that append the run's events (AD-5 rule 5). */
  readonly key?: LogicalKey;
}

/** A run request, discriminated by `identity`. Only an extraction run names images. Examples default to none. */
export type RunRequest<P extends DomainPack, I extends RunIdentity = RunIdentity> = I extends RunIdentity
  ? RunRequestBase & {
      readonly identity: I;
      readonly input: RunInputs<P>[I];
      readonly examples?: ReadonlyArray<{ readonly input: RunInputs<P>[I]; readonly proposal: RunProposals<P>[I] }>;
    } & (I extends "extraction" ? { readonly images?: ReadonlyArray<ImageId> } : { readonly images?: never }) &
      (I extends "distiller"
        ? {
            /** The memory version whose precedents are merged: `RunStarted` records it with the precedent ids. */
            readonly memoryVersionId: MemoryVersionId;
          }
        : { readonly memoryVersionId?: never })
  : never;

/** How a run ended, as `RunEnded` records it. Only `Proposed` carries the proposal. */
export type RunEnding<O> =
  | { readonly _tag: "Proposed"; readonly proposal: O }
  | { readonly _tag: "StoppedOnBudget" }
  | { readonly _tag: "MalformedOutput" }
  | { readonly _tag: "CallFailed" };

export interface RunResult<O> {
  readonly runId: RunId;
  /** The run's last call: the last attempt, or the refused call of a run stopped before any provider request. */
  readonly callId: CallId;
  readonly ending: RunEnding<O>;
}

/** What `run` fails with: a refusal before any append, or Record's own tags. A provider failure is an ending. */
export type RunError =
  | BudgetLimitMissing
  | ScriptedInLive
  | ProviderUnavailable
  | InstructionsMissing
  | ImageMissing
  | BundleVersionNotFound
  | EventRefused
  | RecordUnavailable;

/**
 * A scoring call. The gateway loads the images by id and hands their bytes to `input` only; the bytes reach the
 * provider through the definition's `Decision.Image` fields and nowhere else.
 */
export interface ScoreRequest<
  Input extends Schema.ConstraintCodec<unknown, unknown, never, never>,
  Decisions extends Record<string, Decision.Any>,
> {
  readonly subject: Subject;
  readonly step: StepName;
  readonly purpose: Purpose;
  readonly definition: Decision.Definition<Input, Decisions>;
  readonly images?: ReadonlyArray<ImageId>;
  readonly input: (images: ReadonlyArray<PromptImage>) => Input["Type"];
  readonly key?: LogicalKey;
}

export interface ScoreResult<Decisions extends Record<string, Decision.Any>> {
  readonly callId: CallId;
  readonly answers: Decision.Answers<Decisions>;
}

export type ScoreError =
  | ScriptedInLive
  | ProviderUnavailable
  | ImageMissing
  | ScoringFailed
  | ScoringOutputInvalid
  | EventRefused
  | RecordUnavailable;

export interface GatewayShape<P extends DomainPack = DomainPack> {
  run<I extends RunIdentity>(request: RunRequest<P, I>): Effect.Effect<RunResult<RunProposals<P>[I]>, RunError>;
  score<
    Input extends Schema.ConstraintCodec<unknown, unknown, never, never>,
    Decisions extends Record<string, Decision.Any>,
  >(request: ScoreRequest<Input, Decisions>): Effect.Effect<ScoreResult<Decisions>, ScoreError>;
}

/**
 * What `Gateway.layer` is handed: the database's mode, the scripted provider when the process may use it, and
 * registry entries that replace the real providers (story 27: a provider over a stub transport, in tests). Production
 * compositions pass no `providers`.
 */
export interface GatewayOptions<R> {
  readonly mode: Mode;
  readonly scripted?: ProviderLayer<R>;
  readonly providers?: ProviderOverrides;
}

// ── Pure parts ──────────────────────────────────────────────────────

/** Which model reference serves a call (AD-10). A level is named, never a model id. */
export type ModelRequest =
  | { readonly scoring: true }
  | {
      readonly scoring: false;
      /** The identity name as events record it. */
      readonly identity: string;
      readonly level: Level;
      /** The model of the bundle version that serves the run. */
      readonly bundleModel: ModelReference;
    };

/**
 * The model reference of a call: the scoring model's setting for a scoring call, the analyst's for the analyst, the
 * teacher's at the teacher level, and the bundle version's own at the student level.
 */
export const modelFor = (request: ModelRequest, models: ModelReferences): ModelReference => {
  if (request.scoring) return models.scoring;
  if (request.identity === "analyst") return models.analyst;
  return request.level === "teacher" ? models.teacher : request.bundleModel;
};

/** The identity name a run's events record. */
export const identityNameOf = (pack: DomainPack, identity: RunIdentity): string => {
  switch (identity) {
    case "extraction":
      return pack.schemas.extraction.name;
    case "decision":
      return pack.schemas.decision.name;
    case "distiller":
      return Distiller.identity;
    case "planning":
      return Planning.identity;
    case "interpreting":
      return Interpreting.identity;
  }
};

const proposalSchemaOf = (pack: DomainPack, identity: RunIdentity): Schema.Top => {
  switch (identity) {
    case "extraction":
      return pack.schemas.extraction.proposal;
    case "decision":
      return pack.schemas.decision.proposal;
    case "distiller":
      return Distiller.Proposal;
    case "planning":
      return Planning.Proposal;
    case "interpreting":
      return Interpreting.Proposal;
  }
};

/** The request with its typed members widened: the gateway's body serves every pack and identity alike. */
export interface AnyRunRequest extends RunRequestBase {
  readonly identity: RunIdentity;
  readonly input: unknown;
  readonly examples?: ReadonlyArray<{ readonly input: unknown; readonly proposal: unknown }>;
  readonly images?: ReadonlyArray<ImageId>;
  readonly memoryVersionId?: MemoryVersionId;
}

/**
 * The input `RunStarted` records (AD-5 rule 1: ids, never content). A pack's identities render from their recorded
 * input itself. The shared identities render from content, so the record holds their ids: the distiller's kind,
 * memory version and precedent ids; the analyst's question id with the catalogue's exports, or with the rows' ids and
 * the kernel's figures. Each also holds the budget limit the run was handed (story 69, REQ-443).
 */
export const recordedInputOf = (request: AnyRunRequest): unknown => {
  switch (request.identity) {
    case "extraction":
    case "decision":
      return request.input;
    case "distiller": {
      const input = request.input as Distiller.Input;
      return {
        kind: input.kind,
        memoryVersionId: request.memoryVersionId,
        precedentIds: input.precedents.map((p) => p.precedentId),
        budgetLimit: input.budgetLimit,
      };
    }
    case "planning": {
      const input = request.input as Planning.Input;
      return {
        _tag: "Planning",
        questionId: input.question.questionId,
        exports: input.catalogue,
        budgetLimit: input.budgetLimit,
      };
    }
    case "interpreting": {
      const input = request.input as Interpreting.Input;
      return {
        _tag: "Interpreting",
        questionId: input.question.questionId,
        rowIds: input.rows.map((row) => row.rowId),
        figures: input.figures,
        budgetLimit: input.budgetLimit,
      };
    }
  }
};

/**
 * The prompt of a run. The bundle's types are the pack's or the identity's own; the bare `DomainPack` types them as
 * `unknown`, so each branch narrows the input to what its renderer takes. The caller's request type ties them.
 */
const renderPrompt = (
  pack: DomainPack,
  request: AnyRunRequest,
  bundle: PromptBundle<unknown, unknown>,
  images: ReadonlyArray<PromptImage>,
): Prompt.RawInput => {
  switch (request.identity) {
    case "extraction":
      return pack.renderExtraction(request.input, bundle, images);
    case "decision":
      return pack.renderDecision(request.input, bundle as PromptBundle<unknown, never>);
    case "distiller":
      return Distiller.render(
        request.input as Distiller.Input,
        bundle as PromptBundle<Distiller.Input, Distiller.Proposal>,
      );
    case "planning":
      return Planning.render(
        request.input as Planning.Input,
        bundle as PromptBundle<Planning.Input, Planning.Proposal>,
      );
    case "interpreting":
      return Interpreting.render(
        request.input as Interpreting.Input,
        bundle as PromptBundle<Interpreting.Input, Interpreting.Proposal>,
      );
  }
};

const jobIdOf = (subject: Subject): JobId | undefined => (subject._tag === "Job" ? subject.jobId : undefined);

const newRunId = (): RunId => RunId.make(Bun.randomUUIDv7());
const newCallId = (): CallId => CallId.make(Bun.randomUUIDv7());

/** The finish part of a response, if it has one. */
const finishOf = (parts: ReadonlyArray<Response.AllParts<never>>): Response.FinishPart | undefined =>
  parts.find((part): part is Response.FinishPart => part.type === "finish");

/** The usage of a language-model response, from its finish part. No finish part: nothing reported. */
const responseUsage = (parts: ReadonlyArray<Response.AllParts<never>>): MeteredUsage => {
  const finish = finishOf(parts);
  return finish === undefined
    ? { providerReported: false }
    : usageOf(
        { inputTokens: finish.usage.inputTokens.total, outputTokens: finish.usage.outputTokens.total },
        finish.metadata,
      );
};

/** The text a structured output was decoded from: every text part, joined. */
const responseText = (parts: ReadonlyArray<Response.AllParts<never>>): string =>
  parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");

/** What a provider call answered, once metered: a value with its usage, or output that did not decode. */
type Answered<A> =
  | { readonly _tag: "Answered"; readonly value: A; readonly usage: MeteredUsage }
  | { readonly _tag: "Malformed"; readonly usage: MeteredUsage };

/**
 * How one call ended: answered (metered), failed with its literal (`daily-cap` among them: refused on the day's spend
 * before any request), or refused on the run's budget before any request.
 */
type CallOutcome<A> =
  | Answered<A>
  | { readonly _tag: "Failed"; readonly failure: ModelCallFailed["failure"] }
  | { readonly _tag: "OverBudget" };

/** One call's id, its outcome, and its converted cost when metered and priced. */
interface Called<A> {
  readonly callId: CallId;
  readonly outcome: CallOutcome<A>;
  readonly microUsd?: number;
}

/** The tag a failed call is sealed into inside its span; caught after the span, so it never leaves the gateway. */
type SealedAs = typeof ProviderFailed | typeof ScoringFailed;

// ── The service ─────────────────────────────────────────────────────

const make = <R>(options: GatewayOptions<R>) =>
  Effect.gen(function* () {
    const context = yield* Effect.context<R>();
    const record = yield* RecordService;
    const settings = yield* Settings;
    const pack = yield* Pack;
    const priceLists = yield* PriceLists;
    const db = yield* Db;
    const registry = providerRegistry(options.scripted, options.providers);

    /**
     * The provider of a reference, refused before anything is recorded (AD-10 rule 4): a function from one attempt's
     * limits to that attempt's provider layer. The slot is called once per attempt, never at resolution.
     */
    const providerFor = Effect.fnUntraced(function* (reference: ModelReference) {
      if (options.mode === "live" && reference.provider === "scripted") return yield* new ScriptedInLive();
      const layerOf = yield* registry[reference.provider];
      return (limits: CallLimits): Layer.Layer<LanguageModel.LanguageModel | DecisionModel.DecisionModel> =>
        layerOf(reference.modelId, limits).pipe(Layer.provide(Layer.succeedContext(context)));
    });

    /** The stored images, in order. A missing one refuses the call before anything is recorded. */
    const loadImages = (ids: ReadonlyArray<ImageId>) =>
      Effect.forEach(ids, (imageId) =>
        Effect.flatMap(record.readImage(imageId), (stored) =>
          Option.match(stored, {
            onNone: () => Effect.fail(new ImageMissing()),
            onSome: ({ mediaType, bytes }): Effect.Effect<PromptImage> => Effect.succeed({ imageId, mediaType, bytes }),
          }),
        ),
      );

    /** Appends a call event with the job of the subject and the caller's key. */
    const appendCallEvent = (event: unknown, subject: Subject, key: LogicalKey | undefined) => {
      const jobId = jobIdOf(subject);
      return record.append({
        // A documented narrowing: Record validates the event against the pack's events before storing it.
        event: event as PackEvent,
        ...(jobId === undefined ? {} : { jobId }),
        ...(key === undefined ? {} : { key }),
      });
    };

    /** The counters, after the end event is stored (REQ-261). */
    const count = (result: "metered" | "failed", usage?: MeteredUsage, microUsd?: number) =>
      Effect.gen(function* () {
        yield* callsTotal.pipe(Metric.withAttributes({ result }), Metric.update(1));
        const tokens = (usage?.inputTokens?.value ?? 0) + (usage?.outputTokens?.value ?? 0);
        if (tokens > 0) yield* Metric.update(tokensTotal, tokens);
        if (microUsd !== undefined && microUsd > 0) yield* Metric.update(costMicroUsdTotal, microUsd);
      });

    /** The fields of `ModelCallStarted` that every attempt of a call shares. */
    interface CallBase {
      readonly subject: Subject;
      readonly runId?: RunId;
      readonly step: StepName;
      readonly purpose: Purpose;
      readonly reference: ModelReference;
      readonly scoring: boolean;
      readonly key: LogicalKey | undefined;
    }

    /** Appends a call's `ModelCallStarted`. */
    const appendStarted = (call: CallBase, callId: CallId) =>
      appendCallEvent(
        {
          _tag: "ModelCallStarted",
          callId,
          subject: call.subject,
          ...(call.runId === undefined ? {} : { runId: call.runId }),
          step: call.step,
          purpose: call.purpose,
          model: call.reference,
          scoring: call.scoring,
        },
        call.subject,
        call.key,
      );

    /**
     * A call refused on the run's budget (REQ-091, AD-8): `ModelCallStarted`, then `ModelCallFailed{over-budget}`,
     * and no provider request. Counted as a failed call; nothing to seal, as no provider failed.
     */
    const refusedCall = <A>(call: CallBase) =>
      Effect.gen(function* () {
        const callId = newCallId();
        yield* appendStarted(call, callId);
        yield* appendCallEvent(
          { _tag: "ModelCallFailed", callId, purpose: call.purpose, failure: "over-budget" },
          call.subject,
          call.key,
        );
        yield* count("failed");
        const called: Called<A> = { callId, outcome: { _tag: "OverBudget" } };
        return called;
      });

    /**
     * The daily cap (story 27, REQ-147): whether a call to `reference` is refused on the day's real spend. A scripted
     * reference pays nothing and never queries the sum. The day is the UTC day of the clock Record stamps with.
     */
    const capReached = (reference: ModelReference) =>
      Effect.gen(function* () {
        if (reference.provider === "scripted") return false;
        const { dailyCapMicroUsd } = yield* settings.values;
        const spent = yield* spentToday(db, yield* DateTime.now);
        return reachedCap(spent, dailyCapMicroUsd);
      });

    /**
     * A call refused on the daily cap (REQ-147, INV-7): `ModelCallStarted`, then `ModelCallFailed{daily-cap}`, and no
     * provider request. Counted as a failed call; never retried (the literal is not `transient`).
     */
    const capRefusedCall = <A>(call: CallBase) =>
      Effect.gen(function* () {
        const callId = newCallId();
        yield* appendStarted(call, callId);
        yield* appendCallEvent(
          { _tag: "ModelCallFailed", callId, purpose: call.purpose, failure: "daily-cap" },
          call.subject,
          call.key,
        );
        yield* count("failed");
        const called: Called<A> = { callId, outcome: { _tag: "Failed", failure: "daily-cap" } };
        return called;
      });

    /**
     * One metered call. `ModelCallStarted` is stored before `invoke` runs; `invoke` runs under `timeoutMs`. Inside
     * the `gateway.call` span: an answer is metered; a failure is recorded as `ModelCallFailed` with its literal and
     * then sealed into `sealAs`, so the span's `kernel.failure.reason` and `kernel_sealed_failures_total{site:"gateway"}`
     * carry its tag and nothing else of it leaves. The sealed tag is caught after the span and the call answers
     * `Failed` with the literal. An interrupts-only cause is re-raised untouched and records nothing more.
     */
    const meteredCall = <A>(
      call: CallBase & {
        readonly invoke: Effect.Effect<Answered<A>, unknown>;
        readonly timeoutMs: number;
        readonly sealAs: SealedAs;
        /** The price list the caller holds for the call: a run's cap and its stop use the same prices (AD-8). */
        readonly list: PriceList;
      },
    ) =>
      Effect.gen(function* () {
        const callId = newCallId();
        yield* appendStarted(call, callId);
        let failure: ModelCallFailed["failure"] = "provider";
        const answered = yield* Effect.gen(function* () {
          const outcome = yield* Effect.catchCause(
            call.invoke.pipe(Effect.timeout(call.timeoutMs)),
            (cause): Effect.Effect<{ readonly _tag: "Failed"; readonly cause: Cause.Cause<unknown> }> =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause as Cause.Cause<never>)
                : Effect.succeed({ _tag: "Failed", cause }),
          );
          if (outcome._tag !== "Failed") return outcome;
          failure = failureOfCause(outcome.cause);
          yield* appendCallEvent(
            { _tag: "ModelCallFailed", callId, purpose: call.purpose, failure },
            call.subject,
            call.key,
          );
          yield* count("failed");
          // What the operator needs to see why a provider refused (story 69 fix): tags and numbers only, never the
          // message, the body, the headers or the cause (AD-18, REQ-353). The record keeps its field-free literal.
          const details = failureDetailsOf(outcome.cause);
          yield* Effect.logWarning("model call failed").pipe(
            Effect.annotateLogs({
              "kernel.provider": call.reference.provider,
              "kernel.step": call.step,
              "kernel.purpose": call.purpose,
              "kernel.failure": failure,
              "kernel.failure.reason": details.reason,
              ...(details.status === undefined ? {} : { "http.status": details.status }),
              ...(details.errorType === undefined ? {} : { "kernel.provider.error_type": details.errorType }),
            }),
          );
          return yield* seal("gateway", () => new call.sealAs())(Effect.failCause(outcome.cause));
        }).pipe(
          Effect.withSpan("gateway.call", {
            attributes: {
              "kernel.purpose": call.purpose,
              "kernel.provider": call.reference.provider,
              "kernel.step": call.step,
              "kernel.scoring": call.scoring,
            },
          }),
          Effect.catchIf(
            (error): error is InstanceType<SealedAs> => error instanceof call.sealAs,
            () => Effect.succeed(null),
          ),
        );
        if (answered === null) {
          const called: Called<A> = { callId, outcome: { _tag: "Failed", failure } };
          return called;
        }
        const { usage } = answered;
        const { list } = call;
        const cost =
          usage.inputTokens !== undefined && usage.outputTokens !== undefined
            ? convert(call.reference, usage.inputTokens.value, usage.outputTokens.value, list)
            : undefined;
        yield* appendCallEvent(
          {
            _tag: "ModelCallMetered",
            callId,
            purpose: call.purpose,
            ...(usage.inputTokens === undefined ? {} : { inputTokens: usage.inputTokens }),
            ...(usage.outputTokens === undefined ? {} : { outputTokens: usage.outputTokens }),
            ...(cost === undefined ? {} : { cost }),
            providerReported: usage.providerReported,
          },
          call.subject,
          call.key,
        );
        yield* count("metered", usage, cost?.microUsd);
        const called: Called<A> = {
          callId,
          outcome: answered,
          ...(cost === undefined ? {} : { microUsd: cost.microUsd }),
        };
        return called;
      });

    /**
     * The attempts of one call (story 15, REQ-094): attempt `i` runs; a `transient` failure with `i` below
     * `transientRetries` waits `backoffOf(i)` and tries again, as a fresh metered call. Any other outcome is final.
     * Never `Effect.retry`: each attempt must be its own call, with its own events.
     */
    const withRetries = <A, E, R>(attempt: (i: number) => Effect.Effect<Called<A>, E, R>) =>
      Effect.gen(function* () {
        const { transientRetries } = yield* settings.values;
        for (let i = 0; ; i++) {
          const called = yield* attempt(i);
          if (called.outcome._tag !== "Failed" || called.outcome.failure !== "transient" || i >= transientRetries) {
            return called;
          }
          yield* Effect.sleep(backoffOf(i));
        }
      });

    /**
     * The structured-output call of a run. A per-call span transformer keeps the response parts, which
     * `generateObject` hands it before it decodes, so a malformed answer is still metered with its usage. A success
     * is decoded again from the text with `strict`, through the serving provider's codec (REQ-487): the codec its
     * binding decoded with, so Bedrock's `null` for an absent optional key reads as the absent key, while an excess
     * key or a value the Schema refuses is still a malformed answer.
     */
    const generate = (
      prompt: Prompt.RawInput,
      proposal: Schema.Top,
      providerName: Provider,
      provider: Layer.Layer<LanguageModel.LanguageModel | DecisionModel.DecisionModel>,
    ): Effect.Effect<Answered<unknown>, unknown> =>
      Effect.gen(function* () {
        let parts: ReadonlyArray<Response.AllParts<never>> | undefined;
        const outer = yield* Effect.serviceOption(Telemetry.CurrentSpanTransformer);
        const keep: Telemetry.SpanTransformer = (transformed) => {
          parts = transformed.response as ReadonlyArray<Response.AllParts<never>>;
          if (Option.isSome(outer)) outer.value(transformed);
        };
        // A documented narrowing: a pack's proposal is a `Schema.Top` that needs no services and encodes to an object.
        const schema = proposal as unknown as Schema.Codec<unknown, Record<string, unknown>>;
        return yield* LanguageModel.generateObject({ prompt, schema }).pipe(
          Effect.provideService(Telemetry.CurrentSpanTransformer, keep),
          Effect.provide(provider),
          Effect.flatMap((response) => {
            const content = response.content as ReadonlyArray<Response.AllParts<never>>;
            const usage = responseUsage(content);
            const { codec } = providerCodecs[providerName](proposal as Schema.Codec<unknown, unknown>);
            const decode = Schema.decodeUnknownExit(Schema.fromJsonString(codec), strict);
            const exit = decode(responseText(content));
            return Effect.succeed<Answered<unknown>>(
              exit._tag === "Success" ? { _tag: "Answered", value: exit.value, usage } : { _tag: "Malformed", usage },
            );
          }),
          Effect.catchIf(
            (error): error is AiError.AiError =>
              AiError.isAiError(error) && isMalformedOutput(error) && parts !== undefined,
            () => Effect.succeed<Answered<unknown>>({ _tag: "Malformed", usage: responseUsage(parts ?? []) }),
          ),
        );
      });

    const run = (request: AnyRunRequest) =>
      Effect.gen(function* () {
        // AD-8: the run's limit is in its input; the caller (the walk) put it there. None: refused, nothing recorded.
        const limit = limitOf(request.input);
        if (limit === undefined) return yield* new BudgetLimitMissing();
        const bundleVersion =
          request.bundleVersionId === undefined
            ? yield* settings.liveBundle
            : yield* settings.bundleVersion(request.bundleVersionId);
        const identity = identityNameOf(pack, request.identity);
        const instructions = bundleVersion.bundle.instructions[identity];
        if (instructions === undefined) return yield* new InstructionsMissing();
        const models = yield* settings.models;
        const reference = modelFor(
          { scoring: false, identity, level: request.level, bundleModel: bundleVersion.bundle.model },
          models,
        );
        const provider = yield* providerFor(reference);
        const images = request.identity === "extraction" ? yield* loadImages(request.images ?? []) : [];
        const prompt = renderPrompt(
          pack,
          request,
          { level: request.level, instructions, examples: request.examples ?? [] },
          images,
        );
        const { callTimeouts, imageEstimateTokens } = yield* settings.values;
        const timeoutMs = request.level === "teacher" ? callTimeouts.teacherMs : callTimeouts.studentMs;
        const list = yield* priceLists.current;
        // AD-8: the prompt's estimated size, its text and a fixed estimate per image, priced before the call.
        const estimate = estimatedInputCost(reference, promptTokensOf(prompt, imageEstimateTokens).value, list);

        const started = yield* appendCallEvent(
          {
            _tag: "RunStarted",
            runId: newRunId(),
            subject: request.subject,
            step: request.step,
            level: request.level,
            purpose: request.purpose,
            bundleVersionId: bundleVersion.bundleVersionId,
            identity,
            input: recordedInputOf(request),
          },
          request.subject,
          request.key,
        );
        // A repeat of a stored key returns the first `RunStarted`: the run keeps that run's id.
        const runId = (started.stored.event as { readonly runId: RunId }).runId;

        const call: CallBase = {
          subject: request.subject,
          runId,
          step: request.step,
          purpose: request.purpose,
          reference,
          scoring: false,
          key: request.key,
        };
        const proposal = proposalSchemaOf(pack, request.identity);
        // The run's metered spend so far, in micro-USD: the sum of its calls' converted costs.
        let spent = 0;
        const called: Called<unknown> =
          estimate !== undefined && estimate > limit
            ? yield* refusedCall<unknown>(call)
            : yield* withRetries((_attempt) =>
                Effect.gen(function* () {
                  // REQ-147: each attempt checks the day's spend; a retry after a backoff can cross the cap.
                  if (yield* capReached(reference)) return yield* capRefusedCall<unknown>(call);
                  const outputCap = outputCapOf(limit - spent, reference, list);
                  // A cap of 0 buys nothing: a stop, like the refusal of an oversized prompt.
                  if (outputCap === 0) return yield* refusedCall<unknown>(call);
                  const limits: CallLimits =
                    outputCap === undefined ? { session: runId } : { outputCap, session: runId };
                  const result = yield* meteredCall({
                    ...call,
                    invoke: generate(prompt, proposal, reference.provider, provider(limits)),
                    timeoutMs,
                    sealAs: ProviderFailed,
                    list,
                  });
                  spent += result.microUsd ?? 0;
                  return result;
                }),
              );

        const { outcome } = called;
        const ending: RunEnding<unknown> =
          outcome._tag === "OverBudget"
            ? { _tag: "StoppedOnBudget" }
            : outcome._tag === "Failed"
              ? { _tag: "CallFailed" }
              : spent > limit
                ? { _tag: "StoppedOnBudget" }
                : outcome._tag === "Answered"
                  ? { _tag: "Proposed", proposal: outcome.value }
                  : { _tag: "MalformedOutput" };
        const ended = yield* appendCallEvent(
          { _tag: "RunEnded", runId, level: request.level, purpose: request.purpose, identity, ending },
          request.subject,
          request.key,
        );
        // A key repeat stored nothing: the stop is counted once, with the event that recorded it (REQ-352).
        if (ended.appended && ending._tag === "StoppedOnBudget") yield* Metric.update(budgetStopsTotal, 1);
        // A repeat of a stored key returns the first `RunEnded`: the run answers with the ending the record holds.
        const recorded = ended.appended
          ? ending
          : (ended.stored.event as { readonly ending: RunEnding<unknown> }).ending;
        return { runId, callId: called.callId, ending: recorded };
      });

    const score = <
      Input extends Schema.ConstraintCodec<unknown, unknown, never, never>,
      Decisions extends Record<string, Decision.Any>,
    >(
      request: ScoreRequest<Input, Decisions>,
    ) =>
      Effect.gen(function* () {
        const models = yield* settings.models;
        const reference = modelFor({ scoring: true }, models);
        const provider = yield* providerFor(reference);
        const images = yield* loadImages(request.images ?? []);
        const input = request.input(images);
        const { callTimeouts } = yield* settings.values;
        const list = yield* priceLists.current;
        const call: CallBase = {
          subject: request.subject,
          step: request.step,
          purpose: request.purpose,
          reference,
          scoring: true,
          key: request.key,
        };
        const { callId, outcome: answered } = yield* withRetries((_attempt) =>
          Effect.flatMap(capReached(reference), (capped) =>
            capped
              ? capRefusedCall<Decision.Outcomes<Decisions>>(call)
              : meteredCall({
                  ...call,
                  invoke: DecisionModel.decideSettled(request.definition, { input }).pipe(
                    Effect.provide(provider({})),
                    Effect.map(
                      (response): Answered<Decision.Outcomes<Decisions>> => ({
                        _tag: "Answered",
                        value: response.outcomes,
                        usage: usageOf(
                          { inputTokens: response.usage.inputTokens, outputTokens: response.usage.outputTokens },
                          response.metadata,
                        ),
                      }),
                    ),
                  ),
                  timeoutMs: callTimeouts.scoringMs,
                  sealAs: ScoringFailed,
                  list,
                }),
          ),
        );
        // A provider failure (after its retries), a timeout or the daily cap: `ModelCallFailed` is recorded, the tag
        // is field-free.
        if (answered._tag === "Failed" || answered._tag === "OverBudget") return yield* new ScoringFailed();
        if (answered._tag !== "Answered") return yield* new ScoringOutputInvalid();
        const answers: Record<string, unknown> = {};
        for (const [name, outcome] of Object.entries(answered.value) as Array<
          [string, Decision.Outcome<Decision.Any>]
        >) {
          if (Result.isFailure(outcome)) return yield* new ScoringOutputInvalid();
          answers[name] = outcome.success;
        }
        return { callId, answers: answers as Decision.Answers<Decisions> };
      });

    // The run body is written once over the widened request; `RunRequest` ties input, proposal and identity.
    return Gateway.of({ run: run as GatewayShape["run"], score });
  });

export class Gateway extends Context.Service<Gateway, GatewayShape>()("@kernel/kernel/gateway/Gateway") {
  /**
   * The gateway for a database in `mode`. `scripted` fills the scripted provider's slot; the layer keeps the context
   * the slot requires and provides it to each call's provider layer. Requires `Record`, `Settings`, `Pack`,
   * `PriceLists` and `Db` (the daily cap's sum of the day's spend, story 27).
   */
  static readonly layer = <R = never>(
    options: GatewayOptions<R>,
  ): Layer.Layer<Gateway, never, RecordService | Settings | Pack | PriceLists | Db | R> =>
    Layer.effect(Gateway, make(options));
}

/** Reads the gateway with the content types of the pack the process serves; the same narrowing as `packOf`. */
export const gatewayOf = <P extends DomainPack>(): Effect.Effect<GatewayShape<P>, never, Gateway> =>
  Gateway.useSync((gateway) => gateway as unknown as GatewayShape<P>);
