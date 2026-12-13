import { ATTR_EXCEPTION_TYPE } from "@kernel/observability/attrs";
import { Cause, Cron, DateTime, Effect, type Layer, Result, type Scope } from "effect";
import { ClusterCron, type Sharding } from "effect/cluster";
import { CronFailed } from "./errors.js";
import { seal } from "./seal.js";

/** The names `defineCron` has been called for in this process: two crons of one name would be one entity. */
const defined = new Set<string>();

/**
 * One tick of a cron, sealed: `execute` can fail or die however it likes and the tick still SUCCEEDS, so
 * `ClusterCron` never sees a failure, and therefore never logs one, which it does with the whole `Cause`.
 *
 * The order is the whole design:
 *
 * 1. `Effect.scoped`, so the body's finalizers run inside everything below. `ClusterCron` closes the scope it
 *    provides outside this tick, so a finalizer that dies there would reach its warning with the cause.
 * 2. `seal("cron", …)` replaces any failure or defect with the field-free `CronFailed`, BEFORE the span below can
 *    end with it, and records the original's tag on `kernel_sealed_failures_total{site="cron"}` and as the span's
 *    `kernel.failure.reason`. The span end renders a failed exit's cause, `message` getter and `cause` chain
 *    included, so a span around the raw body would ship them.
 * 3. `Effect.withSpan("Cron.<name>")`, with the cron's name and the tick id as attributes. It ends in ERROR, with
 *    `CronFailed` as its exception.
 * 4. Outside the span, `CronFailed` is settled: one ERROR log line, annotated with the cron's name and the tag, with
 *    NO cause attached (a cause would be rendered by whatever logger is installed), and the tick succeeds. There is
 *    no dead letter: the next tick is the retry.
 *
 * AN INTERRUPT IS RE-RAISED AND COUNTED AS NOTHING. A failure that comes WITH an interrupt is counted and logged, and
 * then the interrupt reasons are re-raised: the tick ends interrupted, never as a success. `ClusterCron` leaves an interrupted tick for the entity manager
 * to replay; counting it here would record a failure for a shutdown.
 *
 * `tickId` is the tick's scheduled time, as ISO text.
 *
 * Exported by its subpath for TESTS, this package's and the worker's handler tests, which drive a cron's body
 * through it. Production code defines a cron with `defineCron`.
 */
export const cronTick =
  (name: string, tickId: string) =>
  <R>(execute: Effect.Effect<void, unknown, R>): Effect.Effect<void, never, Exclude<R, Scope.Scope>> =>
    Effect.scoped(execute).pipe(
      seal("cron", () => new CronFailed()),
      Effect.withSpan(`Cron.${name}`, { attributes: { cron: name, tick: tickId } }),
      // Not `catchTag`: it recovers a MIXED cause (interrupts beside `Fail(CronFailed)`) and drops the interrupts.
      Effect.catchCause((cause) => {
        // The casts are sound: neither cause holds a `Fail` reason.
        if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause as Cause.Cause<never>);
        const logged = Effect.logError("cron tick failed").pipe(
          Effect.annotateLogs({ cron: name, [ATTR_EXCEPTION_TYPE]: "CronFailed" }),
        );
        const interrupts = cause.reasons.filter(Cause.isInterruptReason);
        return interrupts.length === 0
          ? logged
          : Effect.andThen(logged, Effect.failCause(Cause.fromReasons(interrupts) as Cause.Cause<never>));
      }),
    );

/**
 * A cron on the cluster: a `ClusterCron` whose tick can never fail. Each tick runs in a `Cron.<name>` span; a
 * failure or defect is counted by its tag and logged with the cron's name only; interrupts are re-raised.
 * `cronTick` above has the detail.
 *
 * - `name` is the cron's identity in the cluster (entity type `ClusterCron/<name>`). Two crons of one name would be
 *   one entity, so a second definition THROWS.
 * - `cron` is a 5-field (or 6-field, with seconds) expression in UTC, parsed now: an invalid one throws at
 *   definition, not at the first tick.
 * - `execute` is the whole tick. It runs once per tick on whichever runner holds the cron's shard; a tick older
 *   than a day is skipped (upstream's `skipIfOlderThan`).
 * - `execute` may instead be a FUNCTION of the tick's SCHEDULED time: `(scheduledAt) => Effect`. `scheduledAt` is
 *   the instant the tick was scheduled for, as a plain `DateTime.Utc`, the same for a tick delivered late and for a
 *   tick replayed after an interrupt; it is never the clock at execution. The function is called INSIDE the tick's
 *   seal, so a function that throws is sealed like a body that dies.
 *
 * Provide the returned layer with the cluster engine's runner layer (which provides `Sharding`) in the worker.
 */
export const defineCron = <R>(options: {
  readonly name: string;
  readonly cron: string;
  readonly execute: Effect.Effect<void, unknown, R> | ((scheduledAt: DateTime.Utc) => Effect.Effect<void, unknown, R>);
}): Layer.Layer<
  never,
  never,
  Sharding.Sharding | Exclude<Exclude<R, ClusterCron.CurrentScheduledTime | ClusterCron.CronSchedule>, Scope.Scope>
> => {
  if (defined.has(options.name)) {
    throw new Error(`defineCron: a cron named "${options.name}" is already defined`);
  }
  const parsed = Cron.parse(options.cron, "UTC");
  if (Result.isFailure(parsed)) {
    throw new Error(`defineCron(${options.name}): "${options.cron}" is not a cron expression`);
  }
  defined.add(options.name);

  return ClusterCron.make({
    name: options.name,
    cron: parsed.success,
    execute: Effect.flatMap(ClusterCron.CurrentScheduledTime, (scheduled) => {
      const execute = options.execute;
      return cronTick(
        options.name,
        DateTime.formatIso(scheduled),
      )(Effect.isEffect(execute) ? execute : Effect.suspend(() => execute(scheduled)));
    }),
  });
};
