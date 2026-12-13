/**
 * The watchdog and the day close on the CLUSTER engine (story 35: REQ-531; story 93's note). Story 92 proved the
 * watchdog's hand-off of an ENDED walk (REQ-522) on the in-memory engine only; here a runner (`WorkflowRunnerLive`) and
 * a client (`WorkflowClientLive`) in this process share one fresh PostgreSQL database, as the worker and the server
 * do (the arrangement of `packages/kernel/test/inbox/imageBytes.integration.test.ts`), on the live clock.
 *
 * - REQ-531: a stub walk body on `walkOf(stubPack).workflow` (the arrangement of `watchdog.integration.test.ts`) fails in
 *   its `entry` step before any append. Its poll on the client answers `Complete` with a failure, and one watchdog
 *   tick, well under the limit, stores one `HandedOff { trigger: Watchdog }` keyed (execution, `watchdog`).
 * - Story 93's note: a RUNNING `day-close@1` execution (its body held on a Deferred) is polled on the client, and what
 *   the poll returns is asserted and printed. The catch-up (`day-close/start.ts`) reads none as "start this attempt"
 *   and `Suspended` as "settled". The held body is released before the runner's scope closes: a blocked execution
 *   makes the shutdown wait upstream's 15 s.
 */
import { afterAll, assert, beforeAll, describe, expect, it } from "@effect/vitest";
import { ClusterConfig } from "@kernel/config/ClusterConfig";
import { DbConfig } from "@kernel/config/DbConfig";
import type { HandedOff } from "@kernel/domain/events/walk";
import { type ImageId, JobId } from "@kernel/domain/ids";
import { WorkingDay } from "@kernel/domain/vocabulary";
import { defineStep } from "@kernel/durable";
import { WorkflowClientLive } from "@kernel/durable/Client";
import { WorkflowRunnerLive } from "@kernel/durable/Runner";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { packLayer } from "@kernel/kernel/pack";
import { RecordUnavailable } from "@kernel/kernel/record/errors";
import { Record } from "@kernel/kernel/record/Record";
import { Settings } from "@kernel/kernel/settings/Settings";
import { dayClose } from "@kernel/kernel/workflows/day-close/dayClose";
import type { WalkContext } from "@kernel/kernel/workflows/steps/context";
import { walkOf } from "@kernel/kernel/workflows/walk";
import { watchdogStep, watchdogTick } from "@kernel/kernel/workflows/watchdog/watchdog";
import { dbLayerFor, type FreshDatabase, freshDatabase } from "@kernel/test-utils/freshDatabase";
import { stubBundleVersion, stubModels, stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { Deferred, Duration, Effect, Exit, Layer, Option, Redacted, Scope } from "effect";
import { pngBytes, receive, storedOfJob, uuid7 } from "./support.js";

const RUNNER_PORT = 40_000 + Math.floor(Math.random() * 20_000);
const TIMEOUT = 90_000;

const walk = walkOf(stubPack).workflow;

let database: FreshDatabase;

beforeAll(async () => {
  database = await freshDatabase("watchdog_cluster");
}, 60_000);

afterAll(async () => {
  await database?.drop();
});

const configsFor = (url: string) =>
  Layer.mergeAll(
    Layer.succeed(ClusterConfig, {
      pollIntervalMillis: 100,
      retentionDays: 7,
      poolSize: 4,
      runnerHost: "127.0.0.1",
      runnerPort: RUNNER_PORT,
    }),
    Layer.succeed(DbConfig, { url: Redacted.make(url), poolSize: 2, statementTimeoutMillis: 10_000 }),
  );

/** Record, fixed Settings and Calendar and the stub pack, over the file's database. */
const kernelServices = () =>
  Layer.mergeAll(
    Record.layer,
    Settings.fixed({ bundle: stubBundleVersion, policy: stubPolicyVersion, models: stubModels }),
  ).pipe(
    Layer.provideMerge(Layer.mergeAll(Calendar.fixed(WorkingDay.make(3)), packLayer(stubPack))),
    Layer.provideMerge(dbLayerFor(database.url, 4)),
  );

/** What the runner's bodies saw. */
interface Trace {
  /** Jobs whose walk body ran. */
  readonly started: Array<JobId>;
  /** Completed once the held day close's body runs. */
  readonly closeReached: Deferred.Deferred<void>;
  /** The held day close's body returns once this is completed. */
  readonly closeRelease: Deferred.Deferred<void>;
}

/** The stub walk: `entry` fails before any append, so the execution ends `WorkflowFailed` with no step-keyed event. */
const failingWalkBody = (trace: Trace) => (payload: { readonly jobId: JobId }, executionId: string) =>
  Effect.gen(function* () {
    const ctx: WalkContext = { jobId: payload.jobId, executionId, purpose: "live" };
    trace.started.push(ctx.jobId);
    // Fails before the append `entry` would make (`DuplicateChecked` under its key).
    yield* defineStep({ name: "entry", execute: Effect.fail(new RecordUnavailable()) });
    return "handed-off" as const;
  });

/** A day close whose body waits on the trace's release, then returns no items. */
const heldCloseBody = (trace: Trace) => () =>
  Deferred.succeed(trace.closeReached, undefined).pipe(
    Effect.andThen(Deferred.await(trace.closeRelease)),
    Effect.as({ items: 0, excess: 0 }),
  );

/** Both handlers on ONE runner over the file's database. */
const runnerFor = (trace: Trace) =>
  Layer.mergeAll(walk.layer(failingWalkBody(trace)), dayClose.layer(heldCloseBody(trace))).pipe(
    Layer.provide(kernelServices()),
    Layer.provide(WorkflowRunnerLive),
    Layer.provide(configsFor(database.url)),
    Layer.fresh,
  );

/** The client engine with the kernel's services: what the watchdog's tick and the test's polls run on. */
const clientFor = () =>
  kernelServices().pipe(Layer.provideMerge(WorkflowClientLive), Layer.provide(configsFor(database.url)), Layer.fresh);

/** Polls every 100 ms until `check` gives a value; fails the test after `millis`. */
const waitFor = <A, E, R>(label: string, check: Effect.Effect<Option.Option<A>, E, R>, millis = 60_000) =>
  Effect.gen(function* () {
    const deadline = Date.now() + millis;
    while (Date.now() < deadline) {
      const found = yield* check;
      if (Option.isSome(found)) return found.value;
      yield* Effect.sleep(Duration.millis(100));
    }
    return assert.fail(`timed out waiting for: ${label}`);
  });

/** The polled result's tag, read structurally: `none`, `Complete` or `Suspended`. */
const tagOf = (polled: Option.Option<unknown>): string =>
  Option.isNone(polled) ? "none" : String((polled.value as { readonly _tag?: unknown })._tag);

describe("The watchdog and the day close on the cluster engine (story 35)", () => {
  it.live(
    "REQ-531: a walk that fails at its entry polls Complete with a failure; one tick under the limit hands it off; a running day-close is polled",
    () =>
      Effect.gen(function* () {
        const trace: Trace = {
          started: [],
          closeReached: yield* Deferred.make<void>(),
          closeRelease: yield* Deferred.make<void>(),
        };
        const runnerScope = yield* Scope.make();
        yield* Layer.buildWithScope(runnerFor(trace), runnerScope);

        const measured = yield* Effect.gen(function* () {
          // REQ-531.
          const jobId = JobId.make(uuid7());
          yield* receive({
            jobId,
            bytes: pngBytes(`watchdog-cluster:${uuid7()}`),
            item: (imageId: ImageId) => ({ title: "A book", imageId }),
            policyVersionId: stubPolicyVersion.policyVersionId,
          });
          const executionId = yield* walk.execute({ jobId }, { discard: true });
          const ended = yield* waitFor(
            "the walk's execution to end",
            Effect.map(walk.poll(executionId), (polled) =>
              Option.isSome(polled) && polled.value._tag === "Complete" ? Option.some(polled.value) : Option.none(),
            ),
          );
          assert(ended._tag === "Complete" && Exit.isFailure(ended.exit), "the ended execution failed");
          expect(trace.started).toEqual([jobId]);
          expect((yield* storedOfJob(jobId)).map((s) => s.type)).toEqual(["JobReceived"]);

          // Well under the limit (10 minutes): the job was received seconds ago.
          yield* watchdogTick(walk);
          const stored = yield* storedOfJob(jobId);
          const handOffs = stored.filter((s) => s.type === "HandedOff");
          expect(handOffs).toHaveLength(1);
          expect(handOffs[0]?.event as HandedOff).toEqual({
            _tag: "HandedOff",
            jobId,
            trigger: { _tag: "Watchdog" },
          });
          expect(handOffs[0]?.executionId).toBe(executionId);
          expect(handOffs[0]?.stepName).toBe(watchdogStep);
          // The walk was not started again.
          expect(trace.started).toEqual([jobId]);
          // A second tick stores nothing: the job is no longer open.
          yield* watchdogTick(walk);
          expect((yield* storedOfJob(jobId)).filter((s) => s.type === "HandedOff")).toHaveLength(1);

          // Story 93's note: a RUNNING day close, polled on the client.
          const close = { workingDay: WorkingDay.make(2), attempt: 1 };
          const closeId = yield* dayClose.execute(close, { discard: true });
          yield* Deferred.await(trace.closeReached).pipe(Effect.timeout("60 seconds"));
          // Several polls over a second of running, so a reply written late is seen.
          const running: Array<string> = [];
          for (let i = 0; i < 5; i++) {
            running.push(tagOf(yield* dayClose.poll(closeId)));
            yield* Effect.sleep(Duration.millis(250));
          }
          yield* Deferred.succeed(trace.closeRelease, undefined);
          const settled = yield* waitFor(
            "the day close to complete",
            Effect.map(dayClose.poll(closeId), (polled) =>
              Option.isSome(polled) && polled.value._tag === "Complete" ? Option.some(polled.value) : Option.none(),
            ),
          );
          assert(settled._tag === "Complete" && Exit.isSuccess(settled.exit), "the released close succeeded");
          return running;
        }).pipe(
          Effect.provide(clientFor()),
          // Released before the runner closes, whatever happened above.
          Effect.ensuring(Deferred.succeed(trace.closeRelease, undefined)),
          Effect.ensuring(Scope.close(runnerScope, Exit.void)),
        );

        // The measured answer to story 93's note, printed for the plan.
        console.log(`story 93's note: a running day-close@1 polls on the cluster engine as: ${measured.join(", ")}`);
        expect(measured).toEqual(["none", "none", "none", "none", "none"]);
      }),
    TIMEOUT,
  );
});
