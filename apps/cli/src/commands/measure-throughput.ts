/**
 * `just cli measure-throughput` (story 35; REQ-154, OKR-2; INV-3, INV-4, INV-7, INV-15): how many workflow executions
 * a minute the worker manages on the cluster engine with the scripted provider. As the seed users, it sends the
 * simulation's policy, then a load of synthetic jobs through the server with story 72's sender, waits for every
 * outcome, then reads the record's own timestamps for those jobs and prints the rate beside the worker's poll interval
 * and the step count of one job.
 *
 * - INV-4, INV-7: the command starts no walk and calls no model. Jobs go through the server; the worker walks them and
 *   reaches the scripted provider through its gateway. This command imports neither `@kernel/kernel` nor
 *   `@kernel/agents` (`packages/sim/test/sender/scan.test.ts` holds it to that). It loads no golden set.
 * - INV-15: the window is read from the record's `recorded_at`, which Record stamps in the appending process: the
 *   server for `JobReceived`, the worker for the outcome (`DecisionIssued` or `HandedOff`). It runs from the first
 *   job's `JobReceived` to the last outcome, so the sender's own polling does not stretch it. On one box both
 *   processes read one clock; on two, their skew enters the window.
 *
 * Posting: the receipts' right answers are written to the `sim` schema, then the jobs are posted through the typed
 * client, the two employees in turn, at most `--concurrency` posts in flight (default 1: one after another). Then the
 * command waits on the record until every posted job holds an outcome, or the wait ends.
 *
 * Flags, each `--name value` or `--name=value`: `--count <n ≥ 1>` (default 200), `--seed <n>` (default 35),
 * `--prefix <A-Z0-9, ≤ 43>` (default `TP` and the time in base 36, so reruns on one database do not collide),
 * `--server <origin>` (default `http://<HOST>:<PORT>` of the server's configuration), `--wait-seconds <n>` (default
 * 1800): how long to wait for the outcomes, `--concurrency <1..64>` (default 1): posts in flight at once.
 *
 * Prints, in order: `executions <n>`, `window-seconds <s>`, `executions-a-minute <x>`, `posting-seconds <s> (...)`,
 * `bound sender|engine (...)`, `poll-interval-ms <p> (...)`,
 * `steps-of-one-job <median>`, `steps-of-one-job-max <max>`, `outcomes accept=… reject=… handed-off=… pending=…
 * refused=…`. When a job of the load is still pending at the deadline, was refused, or has no outcome in the record,
 * the lines are still printed, then `measure-throughput refused: OutcomesMissing` on stderr and exit code 1. Any other
 * failure prints `measure-throughput refused: <Tag>` (the tag only) and sets exit code 1.
 */

import { ClusterConfig } from "@kernel/config/ClusterConfig";
import { DbConfig } from "@kernel/config/DbConfig";
import { SeedConfig } from "@kernel/config/SeedConfig";
import { ServerConfig } from "@kernel/config/ServerConfig";
import { Db } from "@kernel/db/Db";
import { DbLive } from "@kernel/db/DbLive";
import { dateOfWorkingDay } from "@kernel/domain/workingDay";
import { generateReceipts } from "@kernel/sim/receipts/generate";
import { SimRepository } from "@kernel/sim/receipts/repository";
import { signedIn } from "@kernel/sim/sender/client";
import {
  checkPrefix,
  type Outcome,
  postJob,
  type ReceiptOutcome,
  tagOf as refusalOf,
  sendPolicy,
} from "@kernel/sim/sender/send";
import { Cause, Clock, Console, Duration, Effect, Layer, type Redacted, Schema } from "effect";
import { ConfigError } from "effect/Config";
import { FetchHttpClient } from "effect/http";
import { SqlClient } from "effect/sql/SqlClient";
import { commandArgs } from "../loadCommand.js";

/** An unknown, repeated or valueless flag, a bare word, or a number out of range. */
export class ArgumentsRefused extends Schema.TaggedError<ArgumentsRefused>()("ArgumentsRefused", {}) {}
/** A variable `packages/config` reads did not parse. */
export class ConfigurationRefused extends Schema.TaggedError<ConfigurationRefused>()("ConfigurationRefused", {}) {}
/** The passwords file has no line for a seed user this command signs in as. */
export class SeedPasswordMissing extends Schema.TaggedError<SeedPasswordMissing>()("SeedPasswordMissing", {}) {}
/** The record could not be read. Field-free: an SQL error can render the statement and its parameters. */
export class RecordReadFailed extends Schema.TaggedError<RecordReadFailed>()("RecordReadFailed", {}) {}
/** A job of the load has no outcome: pending at the deadline, refused by the Inbox, or absent from the record. */
export class OutcomesMissing extends Schema.TaggedError<OutcomesMissing>()("OutcomesMissing", {}) {}

/** The seed users this command signs in as (AD-17): one operator and the two employees. */
export const OPERATOR = "mert.kaya";
export const EMPLOYEES = ["ayse.demir", "can.yilmaz"] as const;

const FLAGS = ["count", "seed", "prefix", "server", "wait-seconds", "concurrency"] as const;
type Flag = (typeof FLAGS)[number];

/** The options after parsing and defaults. */
export interface MeasureOptions {
  readonly count: number;
  readonly seed: number;
  readonly prefix: string;
  readonly server: string | undefined;
  readonly waitSeconds: number;
  /** Posts in flight at once. */
  readonly concurrency: number;
}

export const DEFAULT_COUNT = 200;
export const DEFAULT_SEED = 35;
export const DEFAULT_WAIT_SECONDS = 1800;
export const DEFAULT_CONCURRENCY = 1;
/** The most posts in flight: a bound, so a load never fans out to one request per job. */
export const MAX_CONCURRENCY = 64;
const MAX_COUNT = 999_999;
const MAX_SEED = 4_294_967_295;
const MAX_WAIT_SECONDS = 86_400;

/** `TP` and `now` in upper-case base 36: a prefix of its own for each run. */
export const defaultPrefix = (now: number): string => `TP${now.toString(36).toUpperCase()}`;

const integerIn = (text: string | undefined, fallback: number, min: number, max: number): number | undefined => {
  if (text === undefined) return fallback;
  if (!/^[0-9]+$/.test(text)) return undefined;
  const value = Number(text);
  return value >= min && value <= max ? value : undefined;
};

/**
 * Reads `--name value` and `--name=value`. Undefined for anything the command does not take. `now` (milliseconds)
 * names the default prefix; the prefix itself is checked later, by `checkPrefix`.
 */
export const parseMeasureArguments = (argv: ReadonlyArray<string>, now: number): MeasureOptions | undefined => {
  const known = new Set<string>(FLAGS);
  const found: Partial<Record<Flag, string>> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (!arg.startsWith("--")) return undefined;
    const eq = arg.indexOf("=");
    const name = eq < 0 ? arg.slice(2) : arg.slice(2, eq);
    let value: string | undefined;
    if (eq >= 0) value = arg.slice(eq + 1);
    else {
      value = argv[i + 1];
      i += 1;
    }
    if (!known.has(name) || Object.hasOwn(found, name) || value === undefined || value === "") return undefined;
    found[name as Flag] = value;
  }
  const count = integerIn(found.count, DEFAULT_COUNT, 1, MAX_COUNT);
  const seed = integerIn(found.seed, DEFAULT_SEED, 0, MAX_SEED);
  const waitSeconds = integerIn(found["wait-seconds"], DEFAULT_WAIT_SECONDS, 0, MAX_WAIT_SECONDS);
  const concurrency = integerIn(found.concurrency, DEFAULT_CONCURRENCY, 1, MAX_CONCURRENCY);
  if (count === undefined || seed === undefined || waitSeconds === undefined || concurrency === undefined) {
    return undefined;
  }
  return { count, seed, prefix: found.prefix ?? defaultPrefix(now), server: found.server, waitSeconds, concurrency };
};

/** One record event of a job of the load, as the command reads it. */
export interface LoadRow {
  readonly jobId: string;
  readonly type: string;
  readonly executionId: string | null;
  readonly stepName: string | null;
  readonly recordedAt: Date;
  /** A `DecisionIssued`'s `outcome`; null on every other event. */
  readonly outcome?: string | null;
}

/** What the record says about the load. */
export interface Throughput {
  /** Jobs of the load with an outcome in the record: one job is one walk execution. */
  readonly executions: number;
  /** Jobs of the load without one. */
  readonly missing: number;
  /** From the first job's `JobReceived` to the last outcome, in seconds; 0 when no job has an outcome. */
  readonly windowSeconds: number;
  /** From the first to the last `JobReceived` of the load, in seconds: how long the sender took to post it. */
  readonly postingSeconds: number;
  /** `executions` over the window in minutes; 0 when the window is empty. */
  readonly executionsAMinute: number;
  /** The median and the max over the jobs with an outcome of the distinct step names of the job's walk events. */
  readonly stepsMedian: number;
  readonly stepsMax: number;
}

const OUTCOME_TYPES: ReadonlySet<string> = new Set(["DecisionIssued", "HandedOff"]);

const median = (values: ReadonlyArray<number>): number => {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? (sorted[middle] ?? 0) : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
};

/**
 * The load's throughput from its record rows. A job's walk events are the step-keyed events under the execution of
 * its first step-keyed event (the walk's `entry`); a watchdog hand-off is keyed under that execution too and counts as
 * one step. Rows of jobs outside `jobIds` are ignored.
 */
export const throughputOf = (rows: ReadonlyArray<LoadRow>, jobIds: ReadonlyArray<string>): Throughput => {
  const load = new Set(jobIds);
  const byJob = new Map<string, Array<LoadRow>>();
  for (const row of rows) {
    if (!load.has(row.jobId)) continue;
    const list = byJob.get(row.jobId) ?? [];
    list.push(row);
    byJob.set(row.jobId, list);
  }
  let first: number | undefined;
  let last: number | undefined;
  let lastReceived: number | undefined;
  let executions = 0;
  const steps: Array<number> = [];
  for (const jobId of load) {
    const jobRows = [...(byJob.get(jobId) ?? [])].sort((a, b) => a.recordedAt.getTime() - b.recordedAt.getTime());
    const received = jobRows.find((row) => row.type === "JobReceived");
    if (received !== undefined) {
      const at = received.recordedAt.getTime();
      first = first === undefined ? at : Math.min(first, at);
      lastReceived = lastReceived === undefined ? at : Math.max(lastReceived, at);
    }
    const outcome = jobRows.find((row) => OUTCOME_TYPES.has(row.type));
    if (outcome === undefined) continue;
    executions += 1;
    const at = outcome.recordedAt.getTime();
    last = last === undefined ? at : Math.max(last, at);
    const walkExecution = jobRows.find((row) => row.stepName !== null && row.executionId !== null)?.executionId;
    const names = new Set(
      jobRows.flatMap((row) =>
        row.stepName !== null && walkExecution !== undefined && row.executionId === walkExecution ? [row.stepName] : [],
      ),
    );
    steps.push(names.size);
  }
  const windowSeconds = executions > 0 && first !== undefined && last !== undefined ? (last - first) / 1000 : 0;
  return {
    executions,
    missing: load.size - executions,
    windowSeconds,
    postingSeconds: first !== undefined && lastReceived !== undefined ? (lastReceived - first) / 1000 : 0,
    executionsAMinute: windowSeconds > 0 ? executions / (windowSeconds / 60) : 0,
    stepsMedian: median(steps),
    stepsMax: steps.length === 0 ? 0 : Math.max(...steps),
  };
};

/** The outcomes line: `outcomes accept=… reject=… handed-off=… pending=… refused=…`. */
export const outcomesLine = (outcomes: ReadonlyArray<ReceiptOutcome>): string => {
  const counts = { accept: 0, reject: 0, "handed-off": 0, pending: 0, refused: 0 };
  for (const outcome of outcomes) {
    if (outcome._tag === "Refused") counts.refused += 1;
    else counts[outcome.outcome] += 1;
  }
  return `outcomes accept=${counts.accept} reject=${counts.reject} handed-off=${counts["handed-off"]} pending=${counts.pending} refused=${counts.refused}`;
};

/**
 * The share of the window the posting took, at or above which the sender, not the engine, is the bound: the last
 * outcome came about as soon as the last job was posted, so the engine kept pace and the rate is the posting rate.
 */
export const SENDER_BOUND_SHARE = 0.8;

/** Which side bounded the number: `sender` when posting took most of the window, else `engine`. */
export const boundOf = (throughput: Throughput): "sender" | "engine" =>
  throughput.windowSeconds > 0 && throughput.postingSeconds / throughput.windowSeconds >= SENDER_BOUND_SHARE
    ? "sender"
    : "engine";

/** `bound <side> (...)`: the posting's share of the window, and what to do when the sender bounds the number. */
export const boundLine = (throughput: Throughput): string => {
  const share =
    throughput.windowSeconds > 0 ? Math.round((100 * throughput.postingSeconds) / throughput.windowSeconds) : 0;
  return boundOf(throughput) === "sender"
    ? `bound sender (posting took ${share}% of the window; raise --concurrency for the engine's number)`
    : `bound engine (posting took ${share}% of the window)`;
};

/** The lines the command prints, in order. */
export const throughputLines = (throughput: Throughput, pollIntervalMillis: number): ReadonlyArray<string> => [
  `executions ${throughput.executions}`,
  `window-seconds ${throughput.windowSeconds.toFixed(3)}`,
  `executions-a-minute ${throughput.executionsAMinute.toFixed(2)}`,
  `posting-seconds ${throughput.postingSeconds.toFixed(3)} (first to last JobReceived; near window-seconds, the sender bounds the number)`,
  boundLine(throughput),
  `poll-interval-ms ${pollIntervalMillis} (CLUSTER_POLL_INTERVAL_MS as this process reads it; run the worker with the same)`,
  `steps-of-one-job ${throughput.stepsMedian}`,
  `steps-of-one-job-max ${throughput.stepsMax}`,
];

const isConfigError = (error: unknown): error is ConfigError => error instanceof ConfigError;

/**
 * ONE pool of its own over `DbConfig`, for the `sim` schema and the record's reads, built once per run.
 * `Layer.fresh`: the module layers are memoized.
 */
const database = Layer.fresh(
  SimRepository.layer.pipe(Layer.provideMerge(Db.layer), Layer.provideMerge(DbLive), Layer.provide(DbConfig.layer)),
);

/** Rows of `IN` a single read carries. */
const READ_CHUNK = 1_000;

/** The jobs in chunks of `READ_CHUNK`, for `IN` lists. */
const chunksOf = (jobIds: ReadonlyArray<string>) =>
  Array.from({ length: Math.ceil(jobIds.length / READ_CHUNK) }, (_, i) =>
    jobIds.slice(i * READ_CHUNK, (i + 1) * READ_CHUNK),
  );

/** A failed read is `RecordReadFailed`, field-free; an interrupt stays one. */
const sealRead = <A, E, R>(self: Effect.Effect<A, E, R>) =>
  self.pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.fail(new RecordReadFailed()),
    ),
  );

/**
 * The record events of the jobs (`record.events`, `packages/db/src/schema/record.ts`), with `recorded_at` as epoch
 * milliseconds and a decision's outcome. Read with the SQL client: this app does not depend on Drizzle's operators.
 */
const rowsOf = (jobIds: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const read = yield* Effect.forEach(
      chunksOf(jobIds),
      (chunk) =>
        sql<{
          readonly job_id: string;
          readonly type: string;
          readonly execution_id: string | null;
          readonly step_name: string | null;
          readonly recorded_ms: string;
          readonly outcome: string | null;
        }>`SELECT job_id::text AS job_id, type, execution_id, step_name,
              (extract(epoch FROM recorded_at) * 1000)::bigint::text AS recorded_ms,
              CASE WHEN type = 'DecisionIssued' THEN payload->>'outcome' END AS outcome
             FROM record.events WHERE job_id IN ${sql.in(chunk)}`,
    );
    return read.flat().map(
      (row): LoadRow => ({
        jobId: row.job_id,
        type: row.type,
        executionId: row.execution_id,
        stepName: row.step_name,
        recordedAt: new Date(Number(row.recorded_ms)),
        outcome: row.outcome,
      }),
    );
  }).pipe(sealRead);

/** How many of the jobs hold an outcome in the record. */
const outcomesHeld = (jobIds: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const counts = yield* Effect.forEach(
      chunksOf(jobIds),
      (chunk) =>
        sql<{ readonly held: string }>`SELECT count(*)::text AS held FROM record.events
        WHERE job_id IN ${sql.in(chunk)} AND type IN ('DecisionIssued', 'HandedOff')`,
    );
    return counts.flat().reduce((total, row) => total + Number(row.held), 0);
  }).pipe(sealRead);

/** Reads the record between rounds this often while it waits. */
const WAIT_POLL = Duration.millis(500);

/** Waits until every job holds an outcome in the record, or until `wait` has passed. */
const awaitOutcomes = (jobIds: ReadonlyArray<string>, wait: Duration.Input) =>
  Effect.gen(function* () {
    const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(wait);
    while ((yield* outcomesHeld(jobIds)) < jobIds.length) {
      if ((yield* Clock.currentTimeMillis) >= deadline) return;
      yield* Effect.sleep(WAIT_POLL);
    }
  });

/** One posted receipt: its job id, or the tag of the Inbox's refusal. */
export type Posted =
  | { readonly _tag: "Sent"; readonly receiptNumber: string; readonly jobId: string }
  | { readonly _tag: "Refused"; readonly receiptNumber: string; readonly refusal: string };

/** Each posted receipt's outcome as the record holds it: a decision's outcome, `handed-off`, else `pending`. */
export const outcomesOf = (
  posted: ReadonlyArray<Posted>,
  rows: ReadonlyArray<LoadRow>,
): ReadonlyArray<ReceiptOutcome> => {
  const held = new Map<string, Outcome>();
  for (const row of rows) {
    if (row.type === "HandedOff") held.set(row.jobId, "handed-off");
    else if (row.type === "DecisionIssued" && row.outcome != null) held.set(row.jobId, row.outcome as Outcome);
  }
  return posted.map(
    (p): ReceiptOutcome =>
      p._tag === "Sent"
        ? {
            _tag: "Sent",
            receiptNumber: p.receiptNumber,
            jobId: p.jobId as never,
            outcome: held.get(p.jobId) ?? "pending",
          }
        : p,
  );
};

/** The measure command over `argv` (the arguments after the command name). Never touches `process`. */
export const runMeasureThroughput = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const options = parseMeasureArguments(argv, Date.now());
    if (options === undefined) return yield* new ArgumentsRefused();
    const prefix = yield* checkPrefix(options.prefix);

    const configs = yield* Effect.all({ seed: SeedConfig, server: ServerConfig, cluster: ClusterConfig }).pipe(
      Effect.provide(Layer.mergeAll(SeedConfig.layer, ServerConfig.layer, ClusterConfig.layer)),
      Effect.catchIf(isConfigError, () => Effect.fail(new ConfigurationRefused())),
    );
    const passwords = configs.seed.passwords;
    const passwordFromFile = (byName: ReadonlyMap<string, Redacted.Redacted<string>>, name: string) => {
      const password = byName.get(name);
      return password === undefined ? Effect.fail(new SeedPasswordMissing()) : Effect.succeed(password);
    };
    const passwordOf = (name: string) =>
      passwords._tag === "Shared" ? Effect.succeed(passwords.password) : passwordFromFile(passwords.byName, name);
    const base = options.server ?? `http://${configs.server.host}:${configs.server.port}`;

    const operator = yield* signedIn(base, OPERATOR, yield* passwordOf(OPERATOR));
    // INV-15: the receipts are dated on the server's working date.
    const from = dateOfWorkingDay(operator.session.anchorDate, operator.session.workingDay);
    const receipts = yield* Effect.try({
      try: () => generateReceipts({ seed: options.seed, count: options.count, prefix, from, days: 1 }),
      catch: () => new ArgumentsRefused(),
    });
    const [first, second] = yield* Effect.forEach(EMPLOYEES, (name) =>
      Effect.flatMap(passwordOf(name), (password) => signedIn(base, name, password)),
    );
    if (first === undefined || second === undefined) return yield* new ArgumentsRefused();

    yield* sendPolicy(operator.client);
    const employees = [first.client, second.client] as const;
    const { outcomes, throughput } = yield* Effect.gen(function* () {
      const repository = yield* SimRepository;
      yield* repository.write(receipts.map((receipt) => receipt.row));
      // INV-3: through the typed client only; at most `concurrency` posts in flight, the employees in turn.
      const posted = yield* Effect.forEach(
        receipts,
        (receipt, index) =>
          postJob(employees[index % employees.length] ?? first.client, receipt).pipe(
            Effect.match({
              onFailure: (error): Posted => ({
                _tag: "Refused",
                receiptNumber: receipt.fields.receiptNumber,
                refusal: refusalOf(error),
              }),
              onSuccess: (jobId): Posted => ({ _tag: "Sent", receiptNumber: receipt.fields.receiptNumber, jobId }),
            }),
          ),
        { concurrency: options.concurrency },
      );
      const jobIds = posted.flatMap((p) => (p._tag === "Sent" ? [p.jobId] : []));
      yield* awaitOutcomes(jobIds, Duration.seconds(options.waitSeconds));
      const rows = yield* rowsOf(jobIds);
      return { outcomes: outcomesOf(posted, rows), throughput: throughputOf(rows, jobIds) };
    }).pipe(Effect.provide(database));

    for (const line of throughputLines(throughput, configs.cluster.pollIntervalMillis)) yield* Console.log(line);
    yield* Console.log(outcomesLine(outcomes));

    const complete =
      outcomes.every((outcome) => outcome._tag === "Sent" && outcome.outcome !== "pending") && throughput.missing === 0;
    if (!complete) return yield* new OutcomesMissing();
  }).pipe(Effect.provide(FetchHttpClient.layer));

/** The tag of a failure or defect, never its message. */
const tagOf = (cause: Cause.Cause<unknown>): string => {
  const squashed = Cause.squash(cause) as { readonly _tag?: unknown };
  return typeof squashed?._tag === "string" ? squashed._tag : "Defect";
};

export default runMeasureThroughput(commandArgs()).pipe(
  Effect.catchCause((cause) =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.interrupt
      : Console.error(`measure-throughput refused: ${tagOf(cause)}`).pipe(
          Effect.andThen(
            Effect.sync(() => {
              process.exitCode = 1;
            }),
          ),
        ),
  ),
);
