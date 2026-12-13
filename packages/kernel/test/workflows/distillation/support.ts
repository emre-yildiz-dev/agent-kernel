/**
 * What the integration tests of `distillation@1` share (story 59): the kernel's services over the file's fresh
 * database with the stub pack (Record, fixed Settings on {@link DAY}, Memory and Reviews over the database, prices, the
 * gateway with a provider slot), the Inbox, `distillation@1` with test tuning and a STUB `replay@1` on one fresh
 * in-memory engine, seeding helpers (precedents through the real proposal and review, judged cases straight to the
 * tables), and a driver that moves the test clock through the distillation's poll sleeps and the gateway's backoffs.
 *
 * The stub replay appends one keyed `ReplayEnded` naming the distillation, with the result a test scripts per job, or
 * none (a replay the gateway refused). It records every payload it was started with.
 */
import { assert } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { memoryProposals } from "@kernel/db/schema/memory";
import { jobs, judgedPool } from "@kernel/db/schema/projection";
import { events } from "@kernel/db/schema/record";
import { operatorChanges } from "@kernel/db/schema/settings";
import type { Principal } from "@kernel/domain/api/session";
import { DistillationId, JobId, type ProposalId, RunId, UserId } from "@kernel/domain/ids";
import { Kind, type Role, WorkingDay } from "@kernel/domain/vocabulary";
import { WorkflowTestLive } from "@kernel/durable/testing";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Gateway } from "@kernel/kernel/gateway/Gateway";
import { type PriceList, PriceLists } from "@kernel/kernel/gateway/priceList";
import type { ProviderLayer } from "@kernel/kernel/gateway/providers";
import { Inbox } from "@kernel/kernel/inbox/Inbox";
import { Memory } from "@kernel/kernel/memory/Memory";
import { distillationFacts } from "@kernel/kernel/memory/merges";
import { propose, reviewPrecedent } from "@kernel/kernel/memory/proposals";
import { Reviews } from "@kernel/kernel/memory/Reviews";
import { packLayer } from "@kernel/kernel/pack";
import { Record } from "@kernel/kernel/record/Record";
import { Settings } from "@kernel/kernel/settings/Settings";
import type { SettingValues } from "@kernel/kernel/settings/SettingValues";
import type { DistillationTuning } from "@kernel/kernel/workflows/distillation/choices";
import { distillation, distillationOf } from "@kernel/kernel/workflows/distillation/distillation";
import { awaitsMergeReview } from "@kernel/kernel/workflows/distillation/steps";
import { replayOf } from "@kernel/kernel/workflows/replay/replay";
import { walkOf } from "@kernel/kernel/workflows/walk";
import { defaultReaders, RightAnswers, layer as scriptedLayer } from "@kernel/test-utils/scriptedProvider";
import { stubBundleVersion, stubModels, stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { Effect, Exit, Layer, Option } from "effect";
import { TestClock } from "effect/testing";
import { noPrices, uuid7 } from "../support.js";

export { uuid7 };

/** The working day every test runs on. */
export const DAY = 100;

export const walk = walkOf(stubPack);
export const replay = replayOf(stubPack);

/** Short polls, many of them: a loaded machine may take a while to append the stub replays' results. */
export const testTuning = (overrides: Partial<DistillationTuning> = {}): DistillationTuning => ({
  caseLimit: 20,
  pollEvery: "1 second",
  pollLimit: 200,
  ...overrides,
});

export const principalOf = (role: Role): Principal => ({ userId: UserId.make(uuid7()), role });

export const freshKind = () => Kind.make(`special/${uuid7().slice(-8)}`);

/** One start of the stub replay. */
export interface ReplayStart {
  readonly jobId: string;
  readonly bundleVersionId: string;
  readonly distillationId: string;
  readonly memoryVersionId: string | undefined;
}

/** A scripted replay result: an outcome of the stub (`yes`, `no`), `would-pass-up`, or undefined for none at all. */
export type Scripted = "yes" | "no" | "would-pass-up" | undefined;

/** The stub `replay@1`: appends the scripted `ReplayEnded` under its `end` key, or nothing. Records every start. */
export const stubReplay = (script: (start: ReplayStart) => Scripted = () => undefined) => {
  const starts: Array<ReplayStart> = [];
  const layer = replay.workflow.layer((payload, executionId) =>
    Effect.gen(function* () {
      const distillationId = payload.caller._tag === "Distillation" ? payload.caller.distillationId : "";
      const start = {
        jobId: payload.jobId,
        bundleVersionId: payload.bundleVersionId,
        distillationId,
        memoryVersionId: payload.memoryVersionId,
      };
      starts.push(start);
      const result = script(start);
      if (result === undefined) return "would-pass-up" as const;
      yield* (yield* Record).append({
        event: {
          _tag: "ReplayEnded",
          distillationId: DistillationId.make(distillationId),
          jobId: payload.jobId,
          bundleVersionId: payload.bundleVersionId,
          result,
        },
        key: { executionId, stepName: "end" },
      });
      return result;
    }),
  );
  return { layer, starts };
};

export interface EnvOptions {
  readonly slot?: ProviderLayer<RightAnswers>;
  readonly readers?: typeof defaultReaders;
  readonly prices?: PriceList;
  readonly values?: SettingValues;
  readonly tuning?: DistillationTuning;
  /** The distillation's handler in place of the real one over the stub replay: a holding stub. */
  readonly handler?: ReturnType<typeof holdingDistillation>["layer"];
}

/** The scripted teacher priced at 3 and 15 USD per million tokens. */
export const teacherPriced: PriceList = {
  priceListVersionId: noPrices.priceListVersionId,
  prices: [
    {
      provider: "scripted",
      modelId: stubModels.teacher.modelId,
      inputMicroUsdPerMillion: 3_000_000,
      outputMicroUsdPerMillion: 15_000_000,
      maxOutputTokens: 1_000_000,
    },
  ],
};

/**
 * The services, the Inbox, the distillation's handler and the stub replay on ONE fresh in-memory engine. Each provide
 * of `layer` is a new engine build.
 */
export const distillationEnv = (stub: ReturnType<typeof stubReplay>, options: EnvOptions = {}) => {
  const base = Layer.mergeAll(Calendar.fixed(WorkingDay.make(DAY)), packLayer(stubPack));
  const records = Layer.mergeAll(
    Record.layer,
    Settings.fixed({
      bundle: stubBundleVersion,
      policy: stubPolicyVersion,
      models: stubModels,
      ...(options.values === undefined ? {} : { values: options.values }),
    }),
    PriceLists.fixed(options.prices ?? teacherPriced),
    RightAnswers.inMemory([], options.readers ?? defaultReaders),
  ).pipe(Layer.provideMerge(base));
  const kernel = Layer.mergeAll(Memory.layer, Reviews.layer).pipe(
    Layer.provideMerge(Gateway.layer({ mode: "simulation", scripted: options.slot ?? scriptedLayer })),
    Layer.provideMerge(records),
  );
  const handler = options.handler ?? distillationOf(replay.workflow, options.tuning ?? testTuning());
  const engine = Layer.mergeAll(handler, stub.layer).pipe(
    Layer.provideMerge(Layer.fresh(WorkflowTestLive)),
    Layer.provideMerge(kernel),
  );
  return Inbox.layer(walk.workflow).pipe(Layer.provideMerge(engine));
};

/** A stub handler of `distillation@1` that records its starts and ends at once, appending nothing: it stays open. */
export const holdingDistillation = () => {
  const starts: Array<string> = [];
  const layer = distillation.layer(({ distillationId }) =>
    Effect.sync(() => {
      starts.push(distillationId);
      return "abandoned" as const;
    }),
  );
  return { layer, starts };
};

/** Sets `precedentCapacity` straight in the operator-change table: the setting is global to the file's database. */
export const setCapacity = (capacity: number) =>
  Effect.gen(function* () {
    const db = yield* Db;
    yield* db.insert(operatorChanges).values({
      id: uuid7(),
      setting: "precedentCapacity",
      value: capacity,
      proposer: "bootstrap",
      why: "The test's layer size.",
      loosens: false,
      workingDay: DAY,
      appliedAt: new Date(),
    });
  });

/** A precedent proposal of `kind` by a fresh run for a fresh job, with the ruling text `ruling`. */
export const proposeOne = (kind: Kind, ruling = `Ruling ${uuid7().slice(-6)}.`) =>
  propose({
    jobId: JobId.make(uuid7()),
    runId: RunId.make(uuid7()),
    kind,
    precedent: { policyRef: "r1", ruling },
    key: { executionId: uuid7(), stepName: "propose-precedent" },
  });

/** `n` approved precedents of `kind`, through the real review; their ids in commit order. */
export const fill = (kind: Kind, n: number) =>
  Effect.forEach(Array.from({ length: n }), (_, i) =>
    Effect.gen(function* () {
      const proposalId = yield* proposeOne(kind, `Ruling ${i + 1} of ${kind}.`);
      const reviewed = yield* reviewPrecedent({ review: approval(proposalId), by: principalOf("finance") });
      if (reviewed.committed === undefined) return assert.fail("not committed");
      return reviewed.committed.precedentId;
    }),
  );

export const approval = (proposalId: ProposalId, approve = true) => ({
  _tag: "Review" as const,
  subject: { _tag: "Precedent" as const, proposalId },
  approve,
});

export const mergeReviewOf = (distillationId: string, approve = true) => ({
  _tag: "Review" as const,
  subject: { _tag: "Merge" as const, distillationId },
  approve,
});

/** The Inbox's answer to `message` from `principal`: its refusal's tag, or `accepted`. */
export const accept = (message: unknown, principal: Principal) =>
  Effect.gen(function* () {
    const inbox = yield* Inbox;
    return yield* inbox.accept(message, principal).pipe(
      Effect.as("accepted"),
      Effect.catch((error: { readonly _tag: string }) => Effect.succeed(error._tag)),
    );
  });

/**
 * Seeds judged cases of `kind` whose issued outcome is `issued`: each job's `DecisionIssued`, `VerdictReceived`, its
 * pool row (outcome `agree`) and its jobs row, straight to the tables, as a projection rebuild would leave them.
 */
export const seedCases = (kind: Kind, issued: ReadonlyArray<"yes" | "no">) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const ids: Array<JobId> = [];
    for (const outcome of issued) {
      const jobId = JobId.make(uuid7());
      ids.push(jobId);
      yield* db.insert(events).values([
        {
          id: uuid7(),
          type: "DecisionIssued",
          jobId,
          workingDay: DAY,
          recordedAt: new Date(),
          payload: {
            _tag: "DecisionIssued",
            jobId,
            outcome,
            reason: "seeded",
            provisional: true,
            by: { _tag: "Rule", rule: "seeded" },
          },
        },
        {
          id: uuid7(),
          type: "VerdictReceived",
          jobId,
          workingDay: DAY,
          recordedAt: new Date(),
          payload: { _tag: "VerdictReceived", jobId, judge: uuid7(), verdict: outcome, form: { note: "seeded" } },
        },
      ]);
      yield* db.insert(judgedPool).values({ jobId, kind, verdict: outcome, outcome: "agree", judgedDay: DAY });
      yield* db.insert(jobs).values({
        jobId,
        submitterId: uuid7(),
        imageId: `image-${jobId}`,
        receivedDay: DAY,
        status: "decided",
        kind,
        lastPosition: 0,
      });
    }
    return ids;
  });

/**
 * Makes every source job of the proposals of `kind` pass finance's test (AD-16): a `DecisionIssued` for each, then a
 * `QueueDrawn` whose `recordPosition` lies past them, all straight to the record.
 */
export const releaseSourcesToFinance = (kind: Kind) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const proposals = yield* db
      .select({ jobId: memoryProposals.jobId })
      .from(memoryProposals)
      .where(eq(memoryProposals.kind, kind));
    for (const { jobId } of proposals) {
      yield* db.insert(events).values({
        id: uuid7(),
        type: "DecisionIssued",
        jobId,
        workingDay: DAY,
        recordedAt: new Date(),
        payload: {
          _tag: "DecisionIssued",
          jobId,
          outcome: "yes",
          reason: "seeded",
          provisional: true,
          by: { _tag: "Rule", rule: "seeded" },
        },
      });
    }
    const [top] = yield* db.select({ position: sql<number>`max(${events.position})` }).from(events);
    yield* db.insert(events).values({
      id: uuid7(),
      type: "QueueDrawn",
      workingDay: DAY,
      recordedAt: new Date(),
      payload: { _tag: "QueueDrawn", workingDay: DAY, items: [], recordPosition: Number(top?.position ?? 0) },
    });
  });

/** The distillations of `kind` that were started, in append order. */
export const distillationsOf = (kind: Kind) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const rows = yield* db
      .select({ payload: events.payload, executionId: events.executionId })
      .from(events)
      .where(and(eq(events.type, "DistillationStarted"), sql`${events.payload}->>'kind' = ${kind}`))
      .orderBy(asc(events.position));
    return rows.map((row) => DistillationId.make(String((row.payload as { distillationId: string }).distillationId)));
  });

/** The distillation's events of `type`, in append order, with the step that appended each. */
export const eventsOfDistillation = (distillationId: string, type: string) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const rows = yield* db
      .select({ stepName: events.stepName, payload: events.payload, executionId: events.executionId })
      .from(events)
      .where(and(eq(events.type, type), sql`${events.payload}->>'distillationId' = ${distillationId}`))
      .orderBy(asc(events.position));
    return rows.map((row) => ({ stepName: row.stepName, executionId: row.executionId, payload: row.payload as never }));
  });

/** The run events (`RunStarted`, `RunEnded`, call events) whose subject or run is the distillation's. */
export const runEventsOf = (distillationId: string) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const started = yield* db
      .select({ payload: events.payload })
      .from(events)
      .where(
        and(eq(events.type, "RunStarted"), sql`${events.payload}->'subject'->>'distillationId' = ${distillationId}`),
      )
      .orderBy(asc(events.position));
    const runIds = started.map((row) => String((row.payload as { runId: string }).runId));
    const ended =
      runIds.length === 0
        ? []
        : yield* db
            .select({ payload: events.payload })
            .from(events)
            .where(and(eq(events.type, "RunEnded"), inArray(sql`${events.payload}->>'runId'`, runIds)))
            .orderBy(asc(events.position));
    return {
      started: started.map((row) => row.payload as { readonly [key: string]: unknown }),
      ended: ended.map((row) => row.payload as { readonly [key: string]: unknown }),
    };
  });

const clockState = TestClock.testClockWith((clock) => Effect.sync(() => clock.stateUnsafe()));
const livePause = TestClock.withLive(Effect.sleep("10 millis"));

/**
 * Drives the distillation until it completes, or waits for a person's review (`awaiting`). A sleep due within 60 s (a
 * poll, a gateway backoff) is reached by moving the test clock after a short live pause, so the stub replays a step
 * started have appended first.
 */
export const drive = (distillationId: DistillationId) =>
  Effect.gen(function* () {
    const executionId = yield* distillation.executionId({ distillationId });
    for (let i = 0; i < 3_000; i++) {
      const polled = yield* distillation.poll(executionId);
      if (Option.isSome(polled) && polled.value._tag === "Complete") {
        const exit = polled.value.exit;
        if (Exit.isFailure(exit)) return assert.fail("the distillation failed");
        return exit.value;
      }
      if (Option.isSome(polled) && polled.value._tag === "Suspended") {
        const facts = yield* distillationFacts(distillationId);
        if (awaitsMergeReview(facts)) return "awaiting" as const;
      }
      const { timestamp, sleeps } = yield* clockState;
      const next = sleeps.find(([due]) => due - timestamp < 60_000);
      yield* livePause;
      if (next !== undefined) yield* TestClock.adjust(next[0] - timestamp);
    }
    return assert.fail("the distillation did not settle");
  });
