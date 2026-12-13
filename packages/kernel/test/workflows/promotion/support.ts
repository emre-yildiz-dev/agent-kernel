/**
 * What the promotion's integration tests share (story 50): a database bootstrapped with the stub pack, the live Record,
 * Settings (optionally with some values replaced), Reviews and the operator-change store over it, `promotion@1` with
 * test tuning and a STUB `replay@1` on one in-memory engine, the judged pool seeded through its projection table (with
 * the `VerdictReceived` each row's position is read from), and a driver that moves the test clock through the
 * promotion's poll sleeps.
 *
 * The stub replay appends one keyed `ReplayEnded` with the result a test scripts per job and version, or none (a replay
 * the gateway refused: no result). It records every job and version it was started for.
 */
import { assert } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { memoryVersions } from "@kernel/db/schema/memory";
import { jobs, judgedPool } from "@kernel/db/schema/projection";
import { events } from "@kernel/db/schema/record";
import { bundleVersions } from "@kernel/db/schema/settings";
import { BundleVersionId, JobId, PromotionId, UserId } from "@kernel/domain/ids";
import { Kind, WorkingDay } from "@kernel/domain/vocabulary";
import { WorkflowTestLive } from "@kernel/durable/testing";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Reviews } from "@kernel/kernel/memory/Reviews";
import { packLayer } from "@kernel/kernel/pack";
import { Record } from "@kernel/kernel/record/Record";
import { bootstrapDatabase } from "@kernel/kernel/settings/bootstrap";
import { publishBundleVersion } from "@kernel/kernel/settings/bundleVersions";
import { OperatorChanges } from "@kernel/kernel/settings/OperatorChanges";
import { Settings } from "@kernel/kernel/settings/Settings";
import type { SettingValues } from "@kernel/kernel/settings/SettingValues";
import type { PromotionTuning } from "@kernel/kernel/workflows/promotion/choices";
import { promotion, promotionOf } from "@kernel/kernel/workflows/promotion/promotion";
import { awaitingSignature } from "@kernel/kernel/workflows/promotion/steps";
import { replayOf } from "@kernel/kernel/workflows/replay/replay";
import { stubBundleVersion, stubModels, stubPack } from "@kernel/test-utils/stubPack";
import { and, asc, eq, sql } from "drizzle-orm";
import { Effect, Exit, Layer, Option } from "effect";
import { TestClock } from "effect/testing";

export const uuid7 = (): string => Bun.randomUUIDv7();

/** The working day the tests run on: every promotion is requested on it, so it is the order's `asOf`. */
export const DAY = 100;

/** Small batches, a short poll, few polls. */
export const testTuning = (overrides: Partial<PromotionTuning> = {}): PromotionTuning => ({
  batchSize: 20,
  pollEvery: "1 second",
  pollLimit: 10,
  ...overrides,
});

export const replay = replayOf(stubPack);

/** A scripted replay result: one of the stub's outcomes or `would-pass-up`; undefined for no `ReplayEnded` at all. */
export type Scripted = "yes" | "no" | "would-pass-up" | undefined;

/** One start of the stub replay. */
export interface Start {
  readonly jobId: string;
  readonly bundleVersionId: string;
  readonly promotionId: string;
}

/** The stub `replay@1`: appends the scripted `ReplayEnded` under its `end` key, or nothing. Records every start. */
/** Every stub's progress: how many bodies started and how many ended. `drive` waits for them to agree. */
const progress: Array<{ started: number; ended: number }> = [];

export const stubReplay = (script: (start: Start) => Scripted) => {
  const starts: Array<Start> = [];
  const counts = { started: 0, ended: 0 };
  progress.push(counts);
  const layer = replay.workflow.layer((payload, executionId) =>
    Effect.gen(function* () {
      counts.started++;
      const promotionId = payload.caller._tag === "Promotion" ? payload.caller.promotionId : "";
      const start = { jobId: payload.jobId, bundleVersionId: payload.bundleVersionId, promotionId };
      starts.push(start);
      const result = script(start);
      if (result === undefined) return "would-pass-up" as const;
      yield* (yield* Record).append({
        event: {
          _tag: "ReplayEnded",
          promotionId: PromotionId.make(promotionId),
          jobId: payload.jobId,
          bundleVersionId: payload.bundleVersionId,
          result,
        },
        key: { executionId, stepName: "end" },
      });
      return result;
    }).pipe(Effect.ensuring(Effect.sync(() => counts.ended++))),
  );
  return { layer, starts };
};

/** Settings over the database, with `values` replacing the folded ones where given. */
const settingsWith = (values: Partial<SettingValues>) =>
  Layer.effect(
    Settings,
    Effect.gen(function* () {
      const settings = yield* Settings;
      return Settings.of({ ...settings, values: Effect.map(settings.values, (folded) => ({ ...folded, ...values })) });
    }),
  ).pipe(Layer.provide(Settings.layer));

/** The kernel's services over the file's database: fixed Calendar on {@link DAY}, live Record and Settings, Reviews. */
export const servicesFor = (values: Partial<SettingValues> = {}) => {
  const base = Layer.mergeAll(Calendar.fixed(WorkingDay.make(DAY)), packLayer(stubPack));
  const records = Layer.mergeAll(Record.layer, settingsWith(values)).pipe(Layer.provideMerge(base));
  return Layer.mergeAll(Reviews.layer, OperatorChanges.layer).pipe(Layer.provideMerge(records));
};

/**
 * `promotion@1` and the stub replay on ONE fresh in-memory engine, over the services. The engine is `Layer.fresh`, so
 * a second provide inside the first (a crash and resume) is a new build, not the memoized one.
 */
export const engineFor = (
  stub: ReturnType<typeof stubReplay>,
  options: { readonly tuning?: PromotionTuning; readonly values?: Partial<SettingValues> } = {},
) =>
  Layer.mergeAll(promotionOf(replay.workflow, options.tuning ?? testTuning()), stub.layer).pipe(
    Layer.provideMerge(Layer.fresh(WorkflowTestLive)),
    Layer.provideMerge(servicesFor(options.values)),
  );

/** The real bootstrap with the stub pack; a second call changes nothing. */
export const bootstrap = bootstrapDatabase(
  {
    mode: "simulation",
    anchorDate: "2026-11-26",
    student: stubBundleVersion.bundle.model,
    teacher: stubModels.teacher,
    scoring: stubModels.scoring,
    prices: [],
    users: [],
  },
  Effect.succeed(0),
).pipe(Effect.provide(packLayer(stubPack)));

/** The bootstrap's version (number 1): live until a promotion is signed. */
export const seededVersion = Effect.gen(function* () {
  const db = yield* Db;
  const [row] = yield* db.select().from(bundleVersions).where(eq(bundleVersions.number, 1));
  if (row === undefined) return assert.fail("no bundle version 1");
  return BundleVersionId.make(row.id);
});

/** Publishes a new version by `by`, over the seeded memory version, with `examples`. */
export const publish = (
  by: UserId,
  examples: ReadonlyArray<{ readonly jobId: JobId; readonly answer: "yes" | "no" }> = [],
) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const [memory] = yield* db
      .select({ id: memoryVersions.id })
      .from(memoryVersions)
      .orderBy(asc(memoryVersions.number))
      .limit(1);
    if (memory === undefined) return assert.fail("no memory version");
    return yield* publishBundleVersion(
      {
        model: { provider: "scripted", modelId: `student-${uuid7()}` },
        memoryVersionId: memory.id as never,
        instructions: stubPack.defaults.instructions,
        examples,
        values: stubPack.defaults.bundleValues,
      } as never,
      by,
      `publish ${uuid7()}`,
    );
  });

/** One seeded judged receipt. */
export interface Seeded {
  readonly jobId: JobId;
  readonly kind: Kind;
  readonly verdict: "yes" | "no";
  readonly judgedDay?: number;
  /** The kind the jobs projection holds (the kernel-derived kind); the pool row's kind by default. */
  readonly derivedKind?: Kind | null;
}

const chunks = <A>(all: ReadonlyArray<A>, size = 200): ReadonlyArray<ReadonlyArray<A>> =>
  Array.from({ length: Math.ceil(all.length / size) }, (_, i) => all.slice(i * size, (i + 1) * size));

/**
 * Seeds judged receipts, in the order given (the last one is the newest verdict on its day): each job's
 * `VerdictReceived` in the record (its position orders the pool), its pool row and its jobs row. Written straight to
 * the tables, as a projection rebuild would leave them: thousands of receipts in a few statements.
 */
export const seedPool = (receipts: ReadonlyArray<Seeded>) =>
  Effect.gen(function* () {
    const db = yield* Db;
    for (const chunk of chunks(receipts)) {
      yield* db.insert(events).values(
        chunk.map((r) => ({
          id: uuid7(),
          type: "VerdictReceived",
          jobId: r.jobId,
          workingDay: r.judgedDay ?? DAY,
          recordedAt: new Date(),
          payload: {
            _tag: "VerdictReceived",
            jobId: r.jobId,
            judge: uuid7(),
            verdict: r.verdict,
            form: { note: "seeded" },
          },
        })),
      );
      yield* db.insert(judgedPool).values(
        chunk
          .filter((r) => r.derivedKind !== null)
          .map((r) => ({
            jobId: r.jobId,
            kind: r.derivedKind ?? r.kind,
            verdict: r.verdict,
            outcome: null,
            judgedDay: r.judgedDay ?? DAY,
          })),
      );
      yield* db.insert(jobs).values(
        chunk.map((r) => ({
          jobId: r.jobId,
          submitterId: uuid7(),
          imageId: `image-${r.jobId}`,
          receivedDay: r.judgedDay ?? DAY,
          status: "decided",
          kind: r.derivedKind === undefined ? r.kind : r.derivedKind,
          lastPosition: 0,
        })),
      );
    }
  });

/** Appends a job's outcome event straight to the record (a handed-off job), on `day`. */
export const seedHandOff = (jobId: JobId, day: number) =>
  Effect.gen(function* () {
    const db = yield* Db;
    yield* db.insert(events).values({
      id: uuid7(),
      type: "HandedOff",
      jobId,
      workingDay: day,
      recordedAt: new Date(),
      payload: { _tag: "HandedOff", jobId, trigger: { _tag: "CheckFailed", check: "field-check" } },
    });
  });

/** Seeds `ReplayEnded` events of another promotion straight to the record: results a later promotion may reuse. */
export const seedReplays = (
  rows: ReadonlyArray<{
    readonly jobId: JobId;
    readonly bundleVersionId: BundleVersionId;
    readonly result: "yes" | "no";
  }>,
  promotionId: string = uuid7(),
) =>
  Effect.gen(function* () {
    const db = yield* Db;
    for (const chunk of chunks(rows)) {
      yield* db.insert(events).values(
        chunk.map((r) => ({
          id: uuid7(),
          type: "ReplayEnded",
          jobId: r.jobId,
          workingDay: DAY,
          recordedAt: new Date(),
          payload: {
            _tag: "ReplayEnded",
            promotionId,
            jobId: r.jobId,
            bundleVersionId: r.bundleVersionId,
            result: r.result,
          },
        })),
      );
    }
  });

/** `count` judged receipts of `kind`, all judged "no" (the stub's issued side of its counted error) unless `verdict`. */
export const receiptsOf = (kind: string, count: number, verdict: (i: number) => "yes" | "no" = () => "no") =>
  Array.from(
    { length: count },
    (_, i): Seeded => ({ jobId: JobId.make(uuid7()), kind: Kind.make(kind), verdict: verdict(i) }),
  );

/** Appends `PromotionRequested` by `by`, as the Inbox does, and starts `promotion@1` without waiting. */
export const request = (bundleVersionId: BundleVersionId, by: UserId) =>
  Effect.gen(function* () {
    const promotionId = PromotionId.make(uuid7());
    yield* (yield* Record).append({ event: { _tag: "PromotionRequested", promotionId, bundleVersionId, by } });
    const executionId = yield* promotion.execute({ promotionId, bundleVersionId }, { discard: true });
    return { promotionId, executionId };
  });

const clockState = TestClock.testClockWith((clock) => Effect.sync(() => clock.stateUnsafe()));
const livePause = TestClock.withLive(Effect.sleep("5 millis"));

const snapshot = () => progress.map((p) => `${p.started}/${p.ended}`).join(",");

/**
 * Waits on the real clock, at most 5 s, until every stub replay that started has ended and none started during a short
 * pause: the replays a batch started have appended their results before the next poll's clock is reached.
 */
const settle = Effect.gen(function* () {
  for (let i = 0; i < 250; i++) {
    const before = snapshot();
    yield* TestClock.withLive(Effect.sleep("20 millis"));
    if (snapshot() === before && progress.every((p) => p.started === p.ended)) return;
  }
});

/**
 * Drives a promotion until it completes or waits for its signature: before each turn runs `hook` (a test's late
 * append), then moves the test clock to the next poll sleep, or waits a little on the live clock. Returns how it
 * stopped. Before each poll's clock it waits until the stub replays a batch started have ended.
 */
export const drive = <E = never, R = never>(
  a: { readonly promotionId: PromotionId; readonly executionId: string },
  hook: Effect.Effect<void, E, R> = Effect.void as Effect.Effect<void, E, R>,
  options: { readonly stopAwaiting: boolean } = { stopAwaiting: true },
) =>
  Effect.gen(function* () {
    for (let i = 0; i < 20_000; i++) {
      yield* hook;
      const polled = yield* promotion.poll(a.executionId);
      if (Option.isSome(polled) && polled.value._tag === "Complete") {
        const exit = polled.value.exit;
        if (Exit.isFailure(exit)) return assert.fail("the promotion failed");
        return exit.value;
      }
      if (options.stopAwaiting && (yield* awaitingSignature(a.promotionId))) return "awaiting" as const;
      const { timestamp, sleeps } = yield* clockState;
      // A poll sleep is due within the tuning's interval; the engine's own 60 s timer is not one.
      const next = sleeps.find(([due]) => due - timestamp < 60_000);
      // Suspended with no poll sleep due and every replay ended: waiting for its signature.
      if (next === undefined && Option.isSome(polled) && polled.value._tag === "Suspended") {
        yield* settle;
        const still = yield* promotion.poll(a.executionId);
        const after = yield* clockState;
        const pending = after.sleeps.some(([due]) => due - after.timestamp < 60_000);
        if (!pending && Option.isSome(still) && still.value._tag === "Suspended") return "suspended" as const;
      }
      if (next !== undefined) {
        yield* settle;
        yield* TestClock.adjust(next[0] - timestamp);
      } else yield* livePause;
    }
    return assert.fail("the promotion did not settle");
  });

/** Drives a promotion whose signature was completed to its end. */
export const finish = (a: { readonly promotionId: PromotionId; readonly executionId: string }) =>
  drive(a, Effect.void, { stopAwaiting: false });

/** The promotion's events of `type`, in append order, with the step that appended each. */
export const promotionEventsOf = (promotionId: string, type: string) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const rows = yield* db
      .select({ stepName: events.stepName, payload: events.payload, position: events.position })
      .from(events)
      .where(and(eq(events.type, type), sql`${events.payload}->>'promotionId' = ${promotionId}`))
      .orderBy(asc(events.position));
    return rows.map((row) => ({ stepName: row.stepName, payload: row.payload as never, position: row.position }));
  });

/** A user id for a test operator. */
export const userId = () => UserId.make(uuid7());
