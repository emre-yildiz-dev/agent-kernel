/**
 * What the walk's integration tests share (stories 16 and 17): the kernel's services over the file's fresh database
 * (Record, fixed Settings and Calendar, prices, a ladder and a memory the test hands, the gateway with a provider
 * slot), the walk on `WorkflowTestLive`, a driver that starts an execution and moves the test clock through the
 * gateway's retry backoffs, and readers of the record.
 */
import { assert } from "@effect/vitest";
import type { Db } from "@kernel/db/Db";
import {
  type ImageId,
  type JobId,
  type MemoryVersionId,
  type PolicyVersionId,
  PriceListVersionId,
  UserId,
} from "@kernel/domain/ids";
import type { DomainPack } from "@kernel/domain/pack";
import type { Kind } from "@kernel/domain/vocabulary";
import { WorkingDay } from "@kernel/domain/vocabulary";
import { WorkflowTestLive } from "@kernel/durable/testing";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Gateway } from "@kernel/kernel/gateway/Gateway";
import { type PriceList, PriceLists } from "@kernel/kernel/gateway/priceList";
import type { ProviderLayer } from "@kernel/kernel/gateway/providers";
import { Ladder } from "@kernel/kernel/ladder/Ladder";
import { Memory, type StoredPrecedent } from "@kernel/kernel/memory/Memory";
import { packLayer } from "@kernel/kernel/pack";
import type { StoredEvent } from "@kernel/kernel/record/projection";
import { Record } from "@kernel/kernel/record/Record";
import {
  type BundleVersion,
  type ModelReferences,
  type PolicyVersion,
  Settings,
} from "@kernel/kernel/settings/Settings";
import { defaultSettingValues, type SettingValues } from "@kernel/kernel/settings/SettingValues";
import type { walkOf } from "@kernel/kernel/workflows/walk";
import { defaultReaders, type RightAnswerRow, RightAnswers } from "@kernel/test-utils/scriptedProvider";
import { Effect, Exit, Layer, Option } from "effect";
import { TestClock } from "effect/testing";

export const uuid7 = (): string => Bun.randomUUIDv7();

export const priceListVersionId = PriceListVersionId.make("01937a00-0000-7000-8000-0000000000c1");

/** No model priced: every call is unpriced, so no run is refused on its estimate. */
export const noPrices: PriceList = { priceListVersionId, prices: [] };

/** A price list that prices the given scripted model ids at 3 and 15 USD per million tokens. */
export const pricesFor = (...modelIds: ReadonlyArray<string>): PriceList => ({
  priceListVersionId,
  prices: modelIds.map((modelId) => ({
    provider: "scripted" as const,
    modelId,
    inputMicroUsdPerMillion: 3_000_000,
    outputMicroUsdPerMillion: 15_000_000,
    maxOutputTokens: 1_000_000,
  })),
});

/** The default setting values with a run budget of `microUsd` for one identity. */
export const budgetFor = (identity: string, microUsd: number): SettingValues => ({
  ...defaultSettingValues,
  runBudgets: { ...defaultSettingValues.runBudgets, byIdentity: { [identity]: microUsd } },
});

/** How the scripted provider reads a request. */
export type Readers = typeof defaultReaders;

/**
 * Readers whose key reader finds the row of a decision request, which carries no image: the decision input's
 * `receiptNumber` (receipt pack) or, failing that, its `jobId` (stub pack rows use the job id as their receipt number).
 */
export const decisionReaders: Readers = {
  ...defaultReaders,
  key: (text) => /"receiptNumber":"([^"]+)"/.exec(text)?.[1] ?? /"jobId":"([^"]+)"/.exec(text)?.[1],
};

/** A ladder on which exactly `kinds` are earned. */
export const ladderEarning = (kinds: ReadonlyArray<Kind>): Layer.Layer<Ladder> =>
  Layer.succeed(
    Ladder,
    Ladder.of({ earned: (kind) => Effect.succeed(kinds.includes(kind)), earnedKinds: Effect.succeed(kinds) }),
  );

/** A precedent stored in one memory version. */
export interface VersionedPrecedent extends StoredPrecedent {
  readonly memoryVersionId: MemoryVersionId;
}

/** A memory holding `precedents`, each in its own version; a read names the version and maybe a kind. */
export const memoryHolding = (precedents: ReadonlyArray<VersionedPrecedent>): Layer.Layer<Memory> =>
  Layer.succeed(
    Memory,
    Memory.of({
      precedents: (a) =>
        Effect.succeed(
          precedents
            .filter((p) => p.memoryVersionId === a.memoryVersionId && (a.kind === undefined || p.kind === a.kind))
            .map(({ precedentId, kind, precedent }) => ({ precedentId, kind, precedent })),
        ),
    }),
  );

/**
 * The kernel's services for `pack`, with a provider slot, over the file's `Db`. The ladder earns `earned` (none by
 * default); the memory holds `precedents` (none by default) unless `memory` replaces it; the scripted table reads with
 * `decisionReaders`.
 */
export const servicesFor = <P extends DomainPack, R = never>(a: {
  readonly pack: P;
  readonly bundle: BundleVersion<P>;
  readonly policy: PolicyVersion<P>;
  readonly models: ModelReferences;
  readonly slot: ProviderLayer<R>;
  readonly rows?: ReadonlyArray<RightAnswerRow>;
  readonly values?: SettingValues;
  readonly prices?: PriceList;
  readonly earned?: ReadonlyArray<Kind>;
  readonly ladder?: Layer.Layer<Ladder>;
  readonly precedents?: ReadonlyArray<VersionedPrecedent>;
  /** Replaces the memory that holds `precedents`: `Memory.layer` reads the file's database. */
  readonly memory?: Layer.Layer<Memory, never, Db>;
  readonly readers?: Readers;
}) => {
  const base = Layer.mergeAll(Calendar.fixed(WorkingDay.make(3)), packLayer(a.pack));
  const services = Layer.mergeAll(
    Record.layer,
    Settings.fixed({
      bundle: a.bundle,
      policy: a.policy,
      models: a.models,
      ...(a.values === undefined ? {} : { values: a.values }),
    }),
    PriceLists.fixed(a.prices ?? noPrices),
    RightAnswers.inMemory(a.rows ?? [], a.readers ?? decisionReaders),
    a.ladder ?? ladderEarning(a.earned ?? []),
    a.memory ?? memoryHolding(a.precedents ?? []),
  ).pipe(Layer.provideMerge(base));
  return Gateway.layer({ mode: "simulation", scripted: a.slot }).pipe(Layer.provideMerge(services));
};

export type Walk = ReturnType<typeof walkOf>;

/** The walk's handler on a FRESH in-memory engine, over the services. Each provide of it is a new engine build. */
export const engineFor = <ROut, E, RIn>(walk: Walk, services: Layer.Layer<ROut, E, RIn>) =>
  walk.layer.pipe(Layer.provideMerge(WorkflowTestLive), Layer.provideMerge(services));

/** Stores the image and appends the job's `JobReceived`, as the Inbox would. */
export const receive = (a: {
  readonly jobId: JobId;
  readonly bytes: Uint8Array;
  readonly item: (imageId: ImageId) => unknown;
  readonly policyVersionId: PolicyVersionId;
}) =>
  Effect.gen(function* () {
    const record = yield* Record;
    const imageId = yield* record.storeImage(a.bytes, "image/png");
    yield* record.append({
      event: {
        _tag: "JobReceived",
        jobId: a.jobId,
        item: a.item(imageId),
        submitter: UserId.make(uuid7()),
        policyVersionId: a.policyVersionId,
      } as never,
    });
    return imageId;
  });

const clockState = TestClock.testClockWith((clock) => Effect.sync(() => clock.stateUnsafe()));
const livePause = TestClock.withLive(Effect.sleep("5 millis"));

/**
 * Starts the walk for a job and drives it to its end: while it runs, any sleep due within 10 s (a retry backoff) is
 * reached by moving the test clock; otherwise the test waits a little on the live clock (the database is real).
 * Returns the execution id and the stored exit.
 */
export const runWalk = (walk: Walk, jobId: JobId) =>
  Effect.gen(function* () {
    const executionId = yield* walk.workflow.execute({ jobId }, { discard: true });
    for (let i = 0; i < 6_000; i++) {
      const polled = yield* walk.workflow.poll(executionId);
      if (Option.isSome(polled) && polled.value._tag === "Complete") {
        return { executionId, exit: polled.value.exit, polled: polled.value };
      }
      const { timestamp, sleeps } = yield* clockState;
      const backoff = sleeps.find(([due]) => due - timestamp <= 10_000);
      if (backoff !== undefined) yield* TestClock.adjust(backoff[0] - timestamp);
      else yield* livePause;
    }
    return assert.fail("the walk did not finish");
  });

/** Runs the walk and returns how it ended; fails the test if the execution failed. */
export const walkEnd = (walk: Walk, jobId: JobId) =>
  Effect.gen(function* () {
    const { exit, executionId } = yield* runWalk(walk, jobId);
    if (Exit.isFailure(exit)) return assert.fail("the walk failed");
    return { end: exit.value, executionId };
  });

export const storedOfJob = (jobId: JobId) =>
  Effect.gen(function* () {
    const record = yield* Record;
    return yield* record.eventsOfJob(jobId);
  });

export const tagsOfJob = (jobId: JobId) => Effect.map(storedOfJob(jobId), (stored) => stored.map((s) => s.type));

/** The first event of `type` in the job's record, narrowed by its tag. */
export const eventOf = <T extends string>(stored: ReadonlyArray<StoredEvent>, type: T, stepName?: string) =>
  stored.find((s) => s.type === type && (stepName === undefined || s.stepName === stepName))?.event as
    | Extract<StoredEvent["event"], { readonly _tag: T }>
    | undefined;

/** The steps that appended events, in order of their first event, each with its event types in append order. */
export const eventsByStep = (stored: ReadonlyArray<StoredEvent>) => {
  const steps = new Map<string, Array<string>>();
  for (const s of stored) {
    if (s.stepName === null) continue;
    const list = steps.get(s.stepName) ?? [];
    list.push(s.type);
    steps.set(s.stepName, list);
  }
  return Object.fromEntries(steps);
};

export const isModelCall = (type: string) => type.startsWith("ModelCall");

/** A PNG header, then text: the bytes Record stores under their SHA-256. */
export const pngBytes = (text: string) =>
  new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new TextEncoder().encode(text)]);

/** The stored image's id, from the bytes' SHA-256. */
export const sha256 = (bytes: Uint8Array): ImageId =>
  new Bun.CryptoHasher("sha256").update(bytes).digest("hex") as ImageId;
