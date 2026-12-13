/**
 * The watchdog (story 67: REQ-141, REQ-142, REQ-516, INV-5; story 92: REQ-518, REQ-522, REQ-523). Its tick,
 * `watchdogTick`, runs over a stub-pack walk definition whose handler is a stub body registered on `WorkflowTestLive`,
 * against the file's fresh database, with the TestClock. One row of the stories' matrices per test.
 *
 * A walk that ENDS without an outcome is handed off at the next tick (REQ-522), so a test that needs a walk to stay
 * untouched holds it open on a Deferred.
 *
 * The file's database is shared, so a tick also sees the open jobs earlier tests left; every assertion is about the
 * test's own job.
 */
import { assert, expect, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { jobs } from "@kernel/db/schema/projection";
import type { HandedOff } from "@kernel/domain/events/walk";
import { type ImageId, JobId, RunId, UserId } from "@kernel/domain/ids";
import { WorkingDay } from "@kernel/domain/vocabulary";
import { defineStep } from "@kernel/durable";
import { ClusterCallFailed } from "@kernel/durable/errors";
import { WorkflowTestLive } from "@kernel/durable/testing";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { acceptJob } from "@kernel/kernel/inbox/job";
import { packLayer } from "@kernel/kernel/pack";
import { RecordUnavailable } from "@kernel/kernel/record/errors";
import { Record } from "@kernel/kernel/record/Record";
import { Settings } from "@kernel/kernel/settings/Settings";
import { appendKeyed, issueByRule, type WalkContext } from "@kernel/kernel/workflows/steps/context";
import { type ExitResult, ExitResult as ExitResultSchema, exit } from "@kernel/kernel/workflows/steps/exit";
import { walkOf } from "@kernel/kernel/workflows/walk";
import { handOffStuck, watchdogTick } from "@kernel/kernel/workflows/watchdog/watchdog";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { stubBundleVersion, stubModels, stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { eq } from "drizzle-orm";
import { Cause, Deferred, Effect, Exit, Layer, Logger, Option } from "effect";
import { TestClock } from "effect/testing";
import { pngWithText } from "../inbox/fixtures.js";
import { pngBytes, receive, storedOfJob, uuid7 } from "./support.js";

const walk = walkOf(stubPack).workflow;

const OVER_LIMIT = "11 minutes";
const UNDER_LIMIT = "9 minutes";

/** The real `exit` step of a job, held before its append: `reached` once it waits, `release` lets it append. */
interface ExitHold {
  readonly reached: Deferred.Deferred<void>;
  readonly release: Deferred.Deferred<void>;
}

/** What the stub walk did, per test, and how it is told to behave per job. */
interface Trace {
  readonly started: Array<JobId>;
  readonly exitRan: Array<JobId>;
  /** Jobs whose walk is held in `decide/student` until the test completes the Deferred. */
  readonly holds: Map<JobId, Deferred.Deferred<void>>;
  /** Jobs whose walk is held inside `entry`, before its append, until the test completes the Deferred. */
  readonly entryHolds: Map<JobId, Deferred.Deferred<void>>;
  /** Jobs whose `entry` fails before any append: the walk ends `WorkflowFailed`. */
  readonly entryFails: Set<JobId>;
  /** Jobs whose walk runs a decision run and the REAL `exit` step, held before its append. */
  readonly exitHolds: Map<JobId, ExitHold>;
  /** How the real `exit` step's body ended, per job. */
  readonly exitEnded: Map<JobId, Exit.Exit<ExitResult, unknown>>;
}

const newTrace = (): Trace => ({
  started: [],
  exitRan: [],
  holds: new Map(),
  entryHolds: new Map(),
  entryFails: new Set(),
  exitHolds: new Map(),
  exitEnded: new Map(),
});

/** The step-keyed end of a decision run at the student level, with a proposal the stub pack accepts. */
const decisionRunEnded = (ctx: WalkContext) =>
  appendKeyed(ctx, "decide/student", {
    _tag: "RunEnded",
    runId: RunId.make(uuid7()),
    level: "student",
    purpose: "live",
    identity: "chooser",
    ending: { _tag: "Proposed", proposal: { outcome: "yes", ruleId: "r1", reason: "stub", confidence: 0.95 } },
  });

/** The real `exit` step, whose outcome append waits on the hold; how its body ended is recorded. */
const heldExit = (trace: Trace, ctx: WalkContext, exitHold: ExitHold) =>
  exit(stubPack, ctx, "student").pipe(
    Effect.updateService(Record, (record) => ({
      ...record,
      appendOutcome: (input: Parameters<typeof record.appendOutcome>[0]) =>
        Deferred.succeed(exitHold.reached, undefined).pipe(
          Effect.andThen(Deferred.await(exitHold.release)),
          Effect.andThen(record.appendOutcome(input)),
        ),
    })),
    Effect.onExit((ended) => Effect.sync(() => trace.exitEnded.set(ctx.jobId, ended))),
  );

/**
 * The stub walk: `entry` appends `DuplicateChecked` under its key (or is held before it, or fails before it). A job
 * with a hold is then held in `decide/student` until the test releases it, and its `exit` step would issue a decision.
 * A job with an exit hold runs a decision run and the real `exit`. Any other job ends after `entry`, with no outcome.
 */
const stubBody = (trace: Trace) => (payload: { readonly jobId: JobId }, executionId: string) =>
  Effect.gen(function* () {
    const ctx: WalkContext = { jobId: payload.jobId, executionId, purpose: "live" };
    trace.started.push(ctx.jobId);
    const entryHold = trace.entryHolds.get(ctx.jobId);
    const failsAtEntry = trace.entryFails.has(ctx.jobId);
    yield* defineStep({
      name: "entry",
      execute: Effect.gen(function* () {
        if (entryHold !== undefined) yield* Deferred.await(entryHold);
        if (failsAtEntry) return yield* new RecordUnavailable();
        yield* appendKeyed(ctx, "entry", { _tag: "DuplicateChecked", jobId: ctx.jobId });
      }),
    });
    const exitHold = trace.exitHolds.get(ctx.jobId);
    if (exitHold !== undefined) {
      yield* defineStep({ name: "decide/student", execute: Effect.asVoid(decisionRunEnded(ctx)) });
      return yield* defineStep({ name: "exit", success: ExitResultSchema, execute: heldExit(trace, ctx, exitHold) });
    }
    const hold = trace.holds.get(ctx.jobId);
    if (hold === undefined) return "handed-off" as const;
    yield* defineStep({ name: "decide/student", execute: Deferred.await(hold) });
    yield* defineStep({
      name: "exit",
      execute: Effect.sync(() => trace.exitRan.push(ctx.jobId)).pipe(
        Effect.andThen(issueByRule(stubPack, ctx, "exit", { rejection: "no", reason: "stub", rule: "stub" })),
      ),
    });
    return "decided" as const;
  });

/** The kernel services the tick needs, and the stub walk on a fresh in-memory engine. */
const envFor = (trace: Trace) => {
  const base = Layer.mergeAll(Calendar.fixed(WorkingDay.make(3)), packLayer(stubPack));
  const services = Layer.mergeAll(
    Record.layer,
    Settings.fixed({ bundle: stubBundleVersion, policy: stubPolicyVersion, models: stubModels }),
  ).pipe(Layer.provideMerge(base));
  return walk.layer(stubBody(trace)).pipe(Layer.provideMerge(WorkflowTestLive), Layer.provideMerge(services));
};

const livePause = TestClock.withLive(Effect.sleep("5 millis"));

/** Waits (on the live clock: the database is real) until `done` holds; fails the test after a bound. */
const until = <E, R>(label: string, done: Effect.Effect<boolean, E, R>) =>
  Effect.gen(function* () {
    for (let i = 0; i < 2_000; i++) {
      if (yield* done) return;
      yield* Effect.yieldNow;
      yield* livePause;
    }
    return assert.fail(`timed out waiting for: ${label}`);
  });

/** Receives a new job with its own image. */
const receiveJob = (label: string) =>
  Effect.gen(function* () {
    const jobId = JobId.make(uuid7());
    yield* receive({
      jobId,
      bytes: pngBytes(`watchdog-${label}:${uuid7()}`),
      item: (imageId: ImageId) => ({ title: "A book", imageId }),
      policyVersionId: stubPolicyVersion.policyVersionId,
    });
    return jobId;
  });

/** Appends the walk's first step-keyed event for the job, under the walk's own execution id, as `entry` would. */
const entered = (jobId: JobId) =>
  Effect.gen(function* () {
    const executionId = yield* walk.executionId({ jobId });
    yield* appendKeyed({ jobId, executionId, purpose: "live" }, "entry", { _tag: "DuplicateChecked", jobId });
    return executionId;
  });

const handOffsOf = (jobId: JobId) =>
  Effect.map(storedOfJob(jobId), (stored) => stored.filter((s) => s.type === "HandedOff"));

const typesOf = (jobId: JobId) => Effect.map(storedOfJob(jobId), (stored) => stored.map((s) => s.type));

/** The job's outcomes, by type. */
const outcomesOf = (jobId: JobId) =>
  Effect.map(storedOfJob(jobId), (stored) =>
    stored.filter((s) => s.type === "DecisionIssued" || s.type === "HandedOff").map((s) => s.type),
  );

const capturingLogs = () => {
  const lines: Array<string> = [];
  return { lines, layer: Logger.layer([Logger.map(Logger.formatLogFmt, (line) => void lines.push(line))]) };
};

/** The job's status in the jobs projection. */
const statusOf = (jobId: JobId) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const rows = yield* db.select({ status: jobs.status }).from(jobs).where(eq(jobs.jobId, jobId));
    return rows[0]?.status;
  });

layer(freshDatabaseLayer("watchdog"), { timeout: 120_000 })("The watchdog", (it) => {
  it.effect("REQ-141: a job stuck past the limit gets one HandedOff{Watchdog}; a second tick stores nothing", () => {
    const trace = newTrace();
    return Effect.gen(function* () {
      const jobId = yield* receiveJob("stuck");
      const executionId = yield* entered(jobId);
      yield* TestClock.adjust(OVER_LIMIT);

      yield* watchdogTick(walk);
      const handOffs = yield* handOffsOf(jobId);
      expect(handOffs).toHaveLength(1);
      expect(handOffs[0]?.event as HandedOff).toEqual({ _tag: "HandedOff", jobId, trigger: { _tag: "Watchdog" } });
      expect(handOffs[0]?.stepName).toBe("watchdog");
      expect(handOffs[0]?.executionId).toBe(executionId);
      expect(yield* statusOf(jobId)).toBe("handed-off");
      // It was handed off, not started: it had a step-keyed event.
      expect(trace.started).not.toContain(jobId);

      yield* watchdogTick(walk);
      // The keyed append itself ignores a repeat, too.
      yield* handOffStuck({ jobId, executionId, purpose: "live" });
      expect(yield* handOffsOf(jobId)).toHaveLength(1);
    }).pipe(Effect.provide(envFor(trace)));
  });

  it.effect("REQ-141: a job just under the limit is left alone", () => {
    const trace = newTrace();
    return Effect.gen(function* () {
      const jobId = yield* receiveJob("under");
      yield* entered(jobId);
      yield* TestClock.adjust(UNDER_LIMIT);
      yield* watchdogTick(walk);
      expect(yield* handOffsOf(jobId)).toEqual([]);
      expect(yield* statusOf(jobId)).toBe("open");
    }).pipe(Effect.provide(envFor(trace)));
  });

  it.effect("REQ-141: a job with an outcome is untouched", () => {
    const trace = newTrace();
    return Effect.gen(function* () {
      const jobId = yield* receiveJob("decided");
      const executionId = yield* entered(jobId);
      yield* issueByRule(stubPack, { jobId, executionId, purpose: "live" }, "exit", {
        rejection: "no",
        reason: "stub",
        rule: "stub",
      });
      yield* TestClock.adjust(OVER_LIMIT);
      yield* watchdogTick(walk);
      expect(yield* typesOf(jobId)).toEqual(["JobReceived", "DuplicateChecked", "DecisionIssued"]);
      expect(yield* statusOf(jobId)).toBe("decided");
      expect(trace.started).not.toContain(jobId);
    }).pipe(Effect.provide(envFor(trace)));
  });

  it.effect("REQ-142: a job whose walk never started gets its walk started, and is not handed off", () => {
    const trace = newTrace();
    return Effect.gen(function* () {
      const jobId = yield* receiveJob("never-started");
      // The started walk stays running (held after `entry`): an ended one would be handed off (REQ-522).
      trace.holds.set(jobId, yield* Deferred.make<void>());
      const executionId = yield* walk.executionId({ jobId });
      expect(yield* walk.poll(executionId)).toEqual(Option.none());

      yield* watchdogTick(walk);
      yield* until(
        "the stub walk ran for the job",
        Effect.sync(() => trace.started.includes(jobId)),
      );
      yield* until(
        "the walk's entry event",
        Effect.map(typesOf(jobId), (types) => types.includes("DuplicateChecked")),
      );
      // Running, and under the limit: a second tick neither starts it again nor hands it off.
      yield* watchdogTick(walk);
      for (let i = 0; i < 100; i++) yield* Effect.yieldNow;
      yield* livePause;
      expect(yield* walk.poll(executionId)).toEqual(Option.none());
      expect(trace.started.filter((id) => id === jobId)).toHaveLength(1);
      expect(yield* handOffsOf(jobId)).toEqual([]);
      expect(yield* typesOf(jobId)).toEqual(["JobReceived", "DuplicateChecked"]);
    }).pipe(Effect.provide(envFor(trace)));
  });

  it.effect("REQ-142: a job that has a step-keyed event is not started again", () => {
    const trace = newTrace();
    return Effect.gen(function* () {
      const jobId = yield* receiveJob("already-started");
      const executionId = yield* entered(jobId);
      yield* watchdogTick(walk);
      for (let i = 0; i < 100; i++) yield* Effect.yieldNow;
      yield* livePause;
      expect(trace.started).not.toContain(jobId);
      expect(yield* walk.poll(executionId)).toEqual(Option.none());
      expect(yield* handOffsOf(jobId)).toEqual([]);
    }).pipe(Effect.provide(envFor(trace)));
  });

  it.effect(
    "REQ-516: a walk held in its decision step past the limit is interrupted, then handed off; its next step never runs",
    () => {
      const trace = newTrace();
      return Effect.gen(function* () {
        const jobId = yield* receiveJob("slow");
        const hold = yield* Deferred.make<void>();
        trace.holds.set(jobId, hold);
        const executionId = yield* walk.execute({ jobId }, { discard: true });
        yield* until(
          "the walk's entry event",
          Effect.map(typesOf(jobId), (types) => types.includes("DuplicateChecked")),
        );
        yield* TestClock.adjust(OVER_LIMIT);

        // The definition the watchdog is handed, with its interrupt observed: what the record held when it was called.
        const order: Array<string> = [];
        const observed = Object.create(walk, {
          interrupt: {
            value: (id: string) =>
              walk.interrupt(id).pipe(
                Effect.andThen(handOffsOf(jobId)),
                Effect.tap((handOffs) =>
                  Effect.sync(() => order.push(`interrupt ${id}; hand-offs stored: ${handOffs.length}`)),
                ),
                Effect.asVoid,
              ),
          },
        }) as typeof walk;

        yield* watchdogTick(observed);
        // Earlier tests' open jobs are interrupted too: only this job's execution is asserted on.
        expect(order.filter((line) => line.startsWith(`interrupt ${executionId};`))).toEqual([
          `interrupt ${executionId}; hand-offs stored: 0`,
        ]);
        const handOffs = yield* handOffsOf(jobId);
        expect(handOffs).toHaveLength(1);
        expect(handOffs[0]?.event as HandedOff).toEqual({ _tag: "HandedOff", jobId, trigger: { _tag: "Watchdog" } });

        // The step in flight finishes; the walk's next step must not run.
        yield* Deferred.succeed(hold, undefined);
        yield* until(
          "the interrupted execution settled",
          Effect.map(walk.poll(executionId), (polled) => Option.isSome(polled)),
        );
        for (let i = 0; i < 100; i++) yield* Effect.yieldNow;
        yield* livePause;
        expect(trace.exitRan).not.toContain(jobId);
        const types = yield* typesOf(jobId);
        expect(types).toEqual(["JobReceived", "DuplicateChecked", "HandedOff"]);
        expect(types).not.toContain("DecisionIssued");
        expect(yield* statusOf(jobId)).toBe("handed-off");
      }).pipe(Effect.provide(envFor(trace)));
    },
  );

  it.effect("INV-5: a job whose read fails is skipped; the other jobs are still handled", () => {
    const trace = newTrace();
    const logs = capturingLogs();
    return Effect.gen(function* () {
      const failing = yield* receiveJob("failing");
      const healthy = yield* receiveJob("healthy");
      yield* entered(failing);
      yield* entered(healthy);
      yield* TestClock.adjust(OVER_LIMIT);

      yield* watchdogTick(walk).pipe(
        Effect.updateService(Record, (record) => ({
          ...record,
          eventsOfJob: (jobId: JobId) =>
            jobId === failing ? Effect.fail(new RecordUnavailable()) : record.eventsOfJob(jobId),
        })),
        Effect.provide(logs.layer),
      );
      // The capture sees the skip line: the tests that assert its absence rely on it.
      expect(
        logs.lines.filter((line) => line.includes("watchdog skipped a job") && line.includes(failing)),
      ).toHaveLength(1);
      expect(yield* handOffsOf(failing)).toEqual([]);
      expect(yield* handOffsOf(healthy)).toHaveLength(1);

      // The next tick is the retry.
      yield* watchdogTick(walk);
      expect(yield* handOffsOf(failing)).toHaveLength(1);
    }).pipe(Effect.provide(envFor(trace)));
  });
  it.effect(
    "REQ-142: an orphaned job, whose JobReceived the Inbox appended but whose walk start failed, is started",
    () => {
      const trace = newTrace();
      const principal = { userId: UserId.make(uuid7()), role: "employee" as const };
      const message = { _tag: "Job" as const, item: { title: "A book", image: pngWithText(67, `orphan:${uuid7()}`) } };
      return Effect.gen(function* () {
        // The Inbox's real handler, on an engine of its own where the walk is NOT registered: its start dies
        // `ClusterCallFailed` after the `JobReceived` append.
        const accepted = yield* Effect.exit(acceptJob(walk)(message, principal)).pipe(
          Effect.provide(Layer.fresh(WorkflowTestLive)),
        );
        assert(Exit.isFailure(accepted), "acceptJob failed");
        expect(
          accepted.cause.reasons.some(
            (reason) => Cause.isDieReason(reason) && reason.defect instanceof ClusterCallFailed,
          ),
        ).toBe(true);

        // The orphan: found by its submitter, open, `JobReceived` only, and no execution on the worker's engine.
        const db = yield* Db;
        const rows = yield* db
          .select({ jobId: jobs.jobId, status: jobs.status })
          .from(jobs)
          .where(eq(jobs.submitterId, principal.userId));
        expect(rows).toHaveLength(1);
        const jobId = JobId.make((rows[0] as { readonly jobId: string }).jobId);
        expect(rows[0]?.status).toBe("open");
        expect(yield* typesOf(jobId)).toEqual(["JobReceived"]);
        const executionId = yield* walk.executionId({ jobId });
        expect(yield* walk.poll(executionId)).toEqual(Option.none());
        // The started walk stays running (held after `entry`): an ended one would be handed off (REQ-522).
        trace.holds.set(jobId, yield* Deferred.make<void>());

        // The watchdog, on the engine where the walk is registered, starts it.
        yield* watchdogTick(walk);
        yield* until(
          "the stub walk ran for the orphan",
          Effect.sync(() => trace.started.includes(jobId)),
        );
        yield* until(
          "the orphan's entry event",
          Effect.map(typesOf(jobId), (types) => types.includes("DuplicateChecked")),
        );
        expect(yield* walk.poll(executionId)).toEqual(Option.none());
        expect(trace.started.filter((id) => id === jobId)).toHaveLength(1);
        expect(yield* typesOf(jobId)).toEqual(["JobReceived", "DuplicateChecked"]);
        expect(yield* handOffsOf(jobId)).toEqual([]);
      }).pipe(Effect.provide(envFor(trace)));
    },
  );

  it.effect(
    "REQ-518: the walk loses: its exit step, in flight past the limit, ends handed-off without a decision",
    () => {
      const trace = newTrace();
      return Effect.gen(function* () {
        const jobId = yield* receiveJob("walk-loses");
        const exitHold: ExitHold = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() };
        trace.exitHolds.set(jobId, exitHold);
        const executionId = yield* walk.execute({ jobId }, { discard: true });
        // The real `exit` body runs and waits just before its append.
        yield* until("the exit step waits before its append", Deferred.isDone(exitHold.reached));
        yield* TestClock.adjust(OVER_LIMIT);

        yield* watchdogTick(walk);
        expect(yield* outcomesOf(jobId)).toEqual(["HandedOff"]);

        // The exit step's append is refused (`OutcomeExists`); the step ends without error.
        yield* Deferred.succeed(exitHold.release, undefined);
        yield* until(
          "the exit step ended",
          Effect.sync(() => trace.exitEnded.has(jobId)),
        );
        const ended = trace.exitEnded.get(jobId);
        assert(ended !== undefined && Exit.isSuccess(ended), "the exit step ended without error");
        expect(ended.value).toBe("handed-off");
        yield* until(
          "the interrupted execution settled",
          Effect.map(walk.poll(executionId), (polled) => Option.isSome(polled)),
        );
        expect(yield* typesOf(jobId)).toEqual(["JobReceived", "DuplicateChecked", "RunEnded", "HandedOff"]);
        const handOffs = yield* handOffsOf(jobId);
        expect(handOffs[0]?.event as HandedOff).toEqual({ _tag: "HandedOff", jobId, trigger: { _tag: "Watchdog" } });
        expect(yield* statusOf(jobId)).toBe("handed-off");
      }).pipe(Effect.provide(envFor(trace)));
    },
  );

  it.effect(
    "REQ-518: the watchdog loses: a decision committed between its re-read and its hand-off ends the tick quietly",
    () => {
      const trace = newTrace();
      const logs = capturingLogs();
      return Effect.gen(function* () {
        const jobId = yield* receiveJob("watchdog-loses");
        const executionId = yield* entered(jobId);
        yield* TestClock.adjust(OVER_LIMIT);
        const ctx: WalkContext = { jobId, executionId, purpose: "live" };

        // Record as it is, except that the watchdog's SECOND read of this job (its re-read after the interrupt) is
        // answered as read, and the walk's decision commits right after it. This job's hand-off appends are observed:
        // `handOff` counts only an append that stored (`appended: true`).
        let reads = 0;
        const handOffAppends: Array<Exit.Exit<{ readonly appended: boolean }, unknown>> = [];
        const racing = Effect.updateService(Record, (record) => ({
          ...record,
          appendOutcome: (input: Parameters<typeof record.appendOutcome>[0]) =>
            (input.event as { readonly _tag: string })._tag === "HandedOff" && input.jobId === jobId
              ? record
                  .appendOutcome(input)
                  .pipe(Effect.onExit((appended) => Effect.sync(() => handOffAppends.push(appended))))
              : record.appendOutcome(input),
          eventsOfJob: (id: JobId) =>
            id !== jobId
              ? record.eventsOfJob(id)
              : record
                  .eventsOfJob(id)
                  .pipe(
                    Effect.tap(() =>
                      ++reads === 2
                        ? issueByRule(stubPack, ctx, "exit", { rejection: "no", reason: "stub", rule: "stub" }).pipe(
                            Effect.provideService(Record, record),
                            Effect.orDie,
                          )
                        : Effect.void,
                    ),
                  ),
        }));

        yield* watchdogTick(walk).pipe(racing, Effect.provide(logs.layer));
        expect(reads).toBe(2);
        expect(yield* outcomesOf(jobId)).toEqual(["DecisionIssued"]);
        // The watchdog tried this job's hand-off once and it was refused: nothing stored, so nothing counted for it.
        expect(handOffAppends).toHaveLength(1);
        const refused = handOffAppends[0];
        assert(refused !== undefined && Exit.isFailure(refused), "the hand-off append was refused");
        expect(
          refused.cause.reasons.some(
            (reason) =>
              Cause.isFailReason(reason) && (reason.error as { readonly _tag?: unknown })._tag === "OutcomeExists",
          ),
        ).toBe(true);
        expect(logs.lines.filter((line) => line.includes("watchdog skipped a job") && line.includes(jobId))).toEqual(
          [],
        );
        expect(yield* statusOf(jobId)).toBe("decided");
      }).pipe(Effect.provide(envFor(trace)));
    },
  );

  it.effect("REQ-522: a walk that ended WorkflowFailed before any step-keyed event is handed off at once", () => {
    const trace = newTrace();
    const logs = capturingLogs();
    return Effect.gen(function* () {
      const jobId = yield* receiveJob("ended");
      trace.entryFails.add(jobId);
      const executionId = yield* walk.execute({ jobId }, { discard: true });
      yield* until(
        "the walk's execution ended",
        Effect.map(walk.poll(executionId), (polled) => Option.isSome(polled)),
      );
      const polled = yield* walk.poll(executionId);
      assert(Option.isSome(polled) && polled.value._tag === "Complete", "the ended execution polls Complete");
      assert(Exit.isFailure(polled.value.exit), "the execution failed");
      expect(yield* typesOf(jobId)).toEqual(["JobReceived"]);

      // Well before the limit.
      yield* watchdogTick(walk).pipe(Effect.provide(logs.layer));
      const handOffs = yield* handOffsOf(jobId);
      expect(handOffs).toHaveLength(1);
      expect(handOffs[0]?.event as HandedOff).toEqual({ _tag: "HandedOff", jobId, trigger: { _tag: "Watchdog" } });
      expect(handOffs[0]?.executionId).toBe(executionId);
      expect(handOffs[0]?.stepName).toBe("watchdog");
      expect(trace.started.filter((id) => id === jobId)).toHaveLength(1);
      expect(logs.lines.filter((line) => line.includes("watchdog skipped a job") && line.includes(jobId))).toEqual([]);
      expect(yield* statusOf(jobId)).toBe("handed-off");
    }).pipe(Effect.provide(envFor(trace)));
  });

  it.effect(
    "REQ-523: a walk held before its first step-keyed event is handed off past the limit from JobReceived, not before",
    () => {
      const trace = newTrace();
      return Effect.gen(function* () {
        const jobId = yield* receiveJob("held-before-first-step");
        trace.entryHolds.set(jobId, yield* Deferred.make<void>());
        const executionId = yield* walk.execute({ jobId }, { discard: true });
        yield* until(
          "the stub walk ran for the job",
          Effect.sync(() => trace.started.includes(jobId)),
        );

        yield* TestClock.adjust(UNDER_LIMIT);
        yield* watchdogTick(walk);
        for (let i = 0; i < 100; i++) yield* Effect.yieldNow;
        yield* livePause;
        expect(yield* walk.poll(executionId)).toEqual(Option.none());
        expect(yield* typesOf(jobId)).toEqual(["JobReceived"]);
        expect(trace.started.filter((id) => id === jobId)).toHaveLength(1);

        yield* TestClock.adjust("2 minutes");
        yield* watchdogTick(walk);
        const handOffs = yield* handOffsOf(jobId);
        expect(handOffs).toHaveLength(1);
        expect(handOffs[0]?.event as HandedOff).toEqual({ _tag: "HandedOff", jobId, trigger: { _tag: "Watchdog" } });
        expect(handOffs[0]?.executionId).toBe(executionId);
        expect(yield* statusOf(jobId)).toBe("handed-off");
      }).pipe(Effect.provide(envFor(trace)));
    },
  );
});
