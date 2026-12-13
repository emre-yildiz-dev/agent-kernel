/**
 * What the replay's integration tests share (story 49): a Settings layer that serves several bundle and policy
 * versions by id (`Settings.fixed` serves one of each), the kernel's services over the file's database with that
 * layer, the walk and `replay@1` on ONE in-memory engine, a replay driver that moves the test clock through the
 * gateway's retry backoffs, and readers of one execution's events.
 */
import { assert } from "@effect/vitest";
import type { BundleVersionId, DistillationId, JobId, MemoryVersionId, PromotionId } from "@kernel/domain/ids";
import type { DomainPack } from "@kernel/domain/pack";
import { type Kind, WorkingDay } from "@kernel/domain/vocabulary";
import { WorkflowTestLive } from "@kernel/durable/testing";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Gateway } from "@kernel/kernel/gateway/Gateway";
import { type PriceList, PriceLists } from "@kernel/kernel/gateway/priceList";
import type { ProviderLayer } from "@kernel/kernel/gateway/providers";
import { packLayer } from "@kernel/kernel/pack";
import type { StoredEvent } from "@kernel/kernel/record/projection";
import { Record } from "@kernel/kernel/record/Record";
import {
  type BundleVersion,
  BundleVersionNotFound,
  type ModelReferences,
  type PolicyVersion,
  PolicyVersionNotFound,
  Settings,
  type SettingsShape,
} from "@kernel/kernel/settings/Settings";
import { defaultSettingValues, type SettingValues } from "@kernel/kernel/settings/SettingValues";
import type { replayOf } from "@kernel/kernel/workflows/replay/replay";
import { type defaultReaders, type RightAnswerRow, RightAnswers } from "@kernel/test-utils/scriptedProvider";
import { Effect, Exit, Layer, Option } from "effect";
import { TestClock } from "effect/testing";
import {
  decisionReaders,
  ladderEarning,
  memoryHolding,
  noPrices,
  type VersionedPrecedent,
  type Walk,
} from "../support.js";

/**
 * Settings over several versions: `live` is the live bundle version, `bundles` every version a read may name by id;
 * `current` is the current policy version, `policies` every one a read may name.
 */
export const multiVersionSettings = <P extends DomainPack>(a: {
  readonly live: BundleVersion<P>;
  readonly bundles: ReadonlyArray<BundleVersion<P>>;
  readonly current: PolicyVersion<P>;
  readonly policies: ReadonlyArray<PolicyVersion<P>>;
  readonly models: ModelReferences;
  readonly values?: SettingValues;
}): Layer.Layer<Settings> => {
  const bundles = [a.live, ...a.bundles];
  const policies = [a.current, ...a.policies];
  const shape: SettingsShape<P> = {
    values: Effect.succeed(a.values ?? defaultSettingValues),
    models: Effect.succeed(a.models),
    liveBundle: Effect.succeed(a.live),
    bundleVersion: (id) => {
      const found = bundles.find((b) => b.bundleVersionId === id);
      return found === undefined ? Effect.fail(new BundleVersionNotFound()) : Effect.succeed(found);
    },
    policy: Effect.succeed(a.current),
    policyVersion: (id) => {
      const found = policies.find((p) => p.policyVersionId === id);
      return found === undefined ? Effect.fail(new PolicyVersionNotFound()) : Effect.succeed(found);
    },
  };
  return Layer.succeed(Settings, shape);
};

/** The kernel's services for `pack` over the file's `Db`, with the multi-version Settings and a provider slot. */
export const replayServicesFor = <P extends DomainPack, R = never>(a: {
  readonly pack: P;
  readonly settings: Layer.Layer<Settings>;
  readonly slot: ProviderLayer<R>;
  readonly rows?: ReadonlyArray<RightAnswerRow>;
  readonly prices?: PriceList;
  readonly earned?: ReadonlyArray<Kind>;
  readonly precedents?: ReadonlyArray<VersionedPrecedent>;
  readonly readers?: typeof defaultReaders;
}) => {
  const base = Layer.mergeAll(Calendar.fixed(WorkingDay.make(3)), packLayer(a.pack));
  const services = Layer.mergeAll(
    Record.layer,
    a.settings,
    PriceLists.fixed(a.prices ?? noPrices),
    RightAnswers.inMemory(a.rows ?? [], a.readers ?? decisionReaders),
    ladderEarning(a.earned ?? []),
    memoryHolding(a.precedents ?? []),
  ).pipe(Layer.provideMerge(base));
  return Gateway.layer({ mode: "simulation", scripted: a.slot }).pipe(Layer.provideMerge(services));
};

/**
 * What the helpers read of a pack's replay: its handler, and its definition's start and poll. Not the whole value: a
 * pack's narrower result type makes its `workflow.layer` unassignable to the bare pack's.
 */
export type Replay = ReturnType<typeof replayOf>;
export interface ReplayHandler {
  readonly layer: Replay["layer"];
}
export interface ReplayDefinition {
  readonly workflow: Pick<Replay["workflow"], "execute" | "poll">;
}

/** The walk's and the replay's handlers on ONE fresh in-memory engine, over the services. Each provide is a new build. */
export const engineWith = <ROut, E, RIn>(walk: Walk, replay: ReplayHandler, services: Layer.Layer<ROut, E, RIn>) =>
  Layer.mergeAll(walk.layer, replay.layer).pipe(Layer.provideMerge(WorkflowTestLive), Layer.provideMerge(services));

const clockState = TestClock.testClockWith((clock) => Effect.sync(() => clock.stateUnsafe()));
const livePause = TestClock.withLive(Effect.sleep("5 millis"));

/** What a test hands a replay. */
export interface ReplayPayload {
  readonly promotionId: PromotionId;
  /** When set, a distillation starts the replay instead of the promotion. */
  readonly distillationId?: DistillationId;
  readonly jobId: JobId;
  readonly bundleVersionId: BundleVersionId;
  readonly memoryVersionId?: MemoryVersionId;
}

/**
 * Starts the replay for a promotion (or a distillation) and drives it to its end, as `runWalk` drives the walk. Returns the execution id
 * and its result; fails the test if the execution failed.
 */
export const runReplay = (replay: ReplayDefinition, a: ReplayPayload) =>
  Effect.gen(function* () {
    const executionId = yield* replay.workflow.execute(
      {
        caller:
          a.distillationId === undefined
            ? { _tag: "Promotion", promotionId: a.promotionId }
            : { _tag: "Distillation", distillationId: a.distillationId },
        jobId: a.jobId,
        bundleVersionId: a.bundleVersionId,
        ...(a.memoryVersionId === undefined ? {} : { memoryVersionId: a.memoryVersionId }),
      },
      { discard: true },
    );
    for (let i = 0; i < 6_000; i++) {
      const polled = yield* replay.workflow.poll(executionId);
      if (Option.isSome(polled) && polled.value._tag === "Complete") {
        const exit = polled.value.exit;
        if (Exit.isFailure(exit)) return assert.fail("the replay failed");
        return { executionId, result: exit.value as string };
      }
      const { timestamp, sleeps } = yield* clockState;
      const backoff = sleeps.find(([due]) => due - timestamp <= 10_000);
      if (backoff !== undefined) yield* TestClock.adjust(backoff[0] - timestamp);
      else yield* livePause;
    }
    return assert.fail("the replay did not finish");
  });

/** The events one execution appended, in append order. */
export const ofExecution = (stored: ReadonlyArray<StoredEvent>, executionId: string) =>
  stored.filter((s) => s.executionId === executionId);

/** The first event of `type` appended by `executionId`, maybe under `stepName`, narrowed by its tag. */
export const eventIn = <T extends string>(
  stored: ReadonlyArray<StoredEvent>,
  executionId: string,
  type: T,
  stepName?: string,
) =>
  ofExecution(stored, executionId).find((s) => s.type === type && (stepName === undefined || s.stepName === stepName))
    ?.event as Extract<StoredEvent["event"], { readonly _tag: T }> | undefined;

/** The events a replay may append: its runs' and calls' events, and `ReplayEnded`. */
export const replayEventTypes = [
  "RunStarted",
  "RunEnded",
  "ModelCallStarted",
  "ModelCallMetered",
  "ModelCallFailed",
  "ReplayEnded",
] as const;

/** The walk events a replay never appends. */
export const walkEventTypes = [
  "FieldChecked",
  "KindDerived",
  "PassedUp",
  "LevelChosen",
  "ReasonChecked",
  "DecisionIssued",
  "HandedOff",
] as const;
