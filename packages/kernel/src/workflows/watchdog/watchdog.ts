/**
 * The watchdog (story 67, REQ-141, REQ-142, REQ-516; story 92, REQ-518, REQ-522, REQ-523; AD-4, AD-5): a cron that
 * hands off open jobs that nothing will decide. Each tick reads the jobs the projection holds `open` and, per job with
 * no outcome, looks at its walk execution (`walk.executionId({ jobId })`, the walk is keyed by the job id):
 *
 * - the execution has ENDED (its poll answers `Complete`), with no outcome: nothing can still decide the job, so it is
 *   handed off at once (REQ-522);
 * - the job has no step-keyed event: its walk is started, `{ discard: true }` (a start of a walk that exists starts
 *   nothing; REQ-142). "No execution" and "running before its first step" poll alike, so both take this start;
 * - the limit, `watchdogMinutes`, is counted from the walk's FIRST step-keyed event, or from `JobReceived` when there
 *   is none yet (REQ-523). Past it the execution is first interrupted (REQ-516), then, unless an outcome was stored
 *   meanwhile, the job gets `HandedOff { trigger: Watchdog }`.
 *
 * Every hand-off goes through `handOffStuck`, under the key (the walk's execution, step `watchdog`): a repeat stores
 * nothing (INV-5). A job holds one outcome (the index `events_one_outcome`): when the walk's `DecisionIssued` commits
 * first, the hand-off's `OutcomeExists` ends it quietly; when the hand-off commits first, the walk's `exit` ends the
 * same way (REQ-518). So the interrupt needs no guarantee about a step in flight.
 *
 * One job's failure is logged with its job id and skipped; the other jobs are still handled, and the next tick is the
 * retry. A failure to read the open jobs fails the tick, which `defineCron` seals as `CronFailed`.
 *
 * The watchdog takes the walk's DEFINITION (payload `{ jobId }`), never a pack (INV-26): the worker hands it its walk.
 */
import { Db } from "@kernel/db/Db";
import { jobs } from "@kernel/db/schema/projection";
import { JobId } from "@kernel/domain/ids";
import { type DefinedWorkflow, defineCron } from "@kernel/durable";
import { asc, eq } from "drizzle-orm";
import { Cause, DateTime, Duration, Effect, Option, type Schema } from "effect";
import { Calendar } from "../../calendar/Calendar.js";
import { unavailable } from "../../record/errors.js";
import type { StoredEvent } from "../../record/projection.js";
import { isOutcomeType, Record } from "../../record/Record.js";
import { Settings } from "../../settings/Settings.js";
import { handOff, type WalkContext } from "../steps/context.js";

/** The step name the watchdog's hand-off is keyed under, with the walk's execution id. */
export const watchdogStep = "watchdog";

/** A walk definition the watchdog can start and interrupt: payload `{ jobId }`, keyed by the job id. */
export type WatchdogWalk<Name extends string = string, Success extends Schema.Top = Schema.Top> = DefinedWorkflow<
  Name,
  Schema.Struct<{ readonly jobId: typeof JobId }>,
  Success
>;

const isOutcome = (stored: StoredEvent) => isOutcomeType(stored.type);

/**
 * THE watchdog's hand-off: `HandedOff { trigger: Watchdog }` under the key (execution, `watchdog`), counted when stored.
 * Called from exactly one place. Through `handOff`, a job that already holds an outcome (`OutcomeExists`: the walk's
 * decision committed first) ends it quietly: nothing stored, nothing counted, nothing logged.
 */
export const handOffStuck = (ctx: WalkContext) => handOff(ctx, watchdogStep, { _tag: "Watchdog" });

/** The jobs the projection holds open, in the order they were last changed. */
const openJobs = unavailable(
  Effect.gen(function* () {
    const db = yield* Db;
    const rows = yield* db
      .select({ jobId: jobs.jobId })
      .from(jobs)
      .where(eq(jobs.status, "open"))
      .orderBy(asc(jobs.lastPosition));
    return rows.map((row) => JobId.make(row.jobId));
  }),
);

/**
 * Whether the walk's execution has ended: its poll answers `Complete` (checked structurally: no `effect/workflow`
 * import). On the in-memory engine a running execution and none at all both poll as none.
 */
const hasEnded = <Name extends string, Success extends Schema.Top>(
  walk: WatchdogWalk<Name, Success>,
  executionId: string,
) =>
  Effect.map(walk.poll(executionId), (polled) =>
    Option.match(polled as Option.Option<{ readonly _tag: string }>, {
      onNone: () => false,
      onSome: (result) => result._tag === "Complete",
    }),
  );

/** One open job: hand off an ended walk, start a missing one, or interrupt and hand off an overdue one. */
const watchOne = <Name extends string, Success extends Schema.Top>(
  walk: WatchdogWalk<Name, Success>,
  jobId: JobId,
  limitMillis: number,
) =>
  Effect.gen(function* () {
    const record = yield* Record;
    const stored = yield* record.eventsOfJob(jobId);
    // The projection can trail the record by nothing (one transaction), but a job read open may meanwhile have ended.
    if (stored.some(isOutcome)) return;

    const executionId = yield* walk.executionId({ jobId });
    const ctx: WalkContext = { jobId, executionId, purpose: "live" };
    // REQ-522: an execution that ended without an outcome can decide nothing more.
    if (yield* hasEnded(walk, executionId)) {
      yield* handOffStuck(ctx);
      return;
    }

    const first = stored.find((s) => s.stepName !== null && s.executionId !== null);
    // REQ-142: a no-op when the walk is already running.
    if (first === undefined) yield* walk.execute({ jobId }, { discard: true });

    // REQ-523: before its first step-keyed event, the limit counts from `JobReceived`.
    const from = first ?? stored.find((s) => s.type === "JobReceived");
    if (from === undefined) return;
    const now = yield* (yield* Calendar).now;
    if (Duration.toMillis(DateTime.distance(from.recordedAt, now)) <= limitMillis) return;

    // REQ-516: interrupt first, so a slow walk stops spending. A step in flight can still append; the one-outcome
    // index settles which outcome stands (REQ-518).
    yield* walk.interrupt(executionId);
    if ((yield* record.eventsOfJob(jobId)).some(isOutcome)) return;
    yield* handOffStuck(ctx);
  });

/**
 * One watchdog tick over every open job. Exported for tests, which drive it on the in-memory engine; production runs
 * it only through `watchdogOf`.
 */
export const watchdogTick = <Name extends string, Success extends Schema.Top>(walk: WatchdogWalk<Name, Success>) =>
  Effect.gen(function* () {
    const { watchdogMinutes } = yield* (yield* Settings).values;
    const limitMillis = watchdogMinutes * 60_000;
    const open = yield* openJobs;
    yield* Effect.forEach(
      open,
      (jobId) =>
        watchOne(walk, jobId, limitMillis).pipe(
          // Per job: a failure is logged with the job id only (no cause: it may quote event content) and skipped.
          // As `cronTick`: interrupts only are re-raised; a failure is logged once, then any interrupt beside it is
          // re-raised.
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause as Cause.Cause<never>);
            const logged = Effect.logWarning("watchdog skipped a job").pipe(Effect.annotateLogs({ jobId }));
            const interrupts = cause.reasons.filter(Cause.isInterruptReason);
            return interrupts.length === 0
              ? logged
              : Effect.andThen(logged, Effect.failCause(Cause.fromReasons(interrupts) as Cause.Cause<never>));
          }),
        ),
      { discard: true },
    );
  });

/** THE watchdog cron: every minute, on the worker only. Call it once: `defineCron` refuses a second "watchdog". */
export const watchdogOf = <Name extends string, Success extends Schema.Top>(walk: WatchdogWalk<Name, Success>) =>
  defineCron({ name: "watchdog", cron: "* * * * *", execute: watchdogTick(walk) });
