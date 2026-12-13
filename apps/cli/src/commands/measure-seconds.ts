/**
 * `just cli measure-seconds` (story 65; REQ-153, OKR-1; INV-4, INV-7, INV-9, INV-17): the seconds from a job's
 * `JobReceived` to its `DecisionIssued`, as the `trace` export stamps them (Record's `recordedAt`). It signs in once as
 * an operator through the typed client, takes the job from `--job` or the newest decided row of the `jobs` export,
 * reads that job's trace and prints one line.
 *
 * - INV-4, INV-7: the command starts no workflow and calls no model. It imports neither `@kernel/kernel` nor
 *   `@kernel/agents` (`packages/sim/test/sender/scan.test.ts` holds it to that). It reads over HTTP only: no SQL, no
 *   `Db` layer.
 * - INV-9: the number is not a metered quantity, so it carries no trust label; it is printed as `(measured)`.
 * - INV-17: the principal comes from the session. The command checks that the session's role is operator.
 * - The password comes from `SeedConfig` (`SEED_USER_PASSWORD`, or the `seed-passwords` file under
 *   `CREDENTIALS_DIRECTORY`, looked up by `--operator`), never from a flag. It stays `Redacted` and is never printed.
 *   The shared default password is refused before any request unless `ALLOW_DEFAULT_SEED_PASSWORD=true`.
 * - It signs in exactly once: live sign-ins are throttled.
 *
 * Flags, each `--name value` or `--name=value`, each at most once: `--job <uuid v7>` (default: the decided job received
 * last), `--operator <name>` (default `mert.kaya`), `--server <origin>` (default `http://<HOST>:<PORT>` of the
 * server's configuration). Against live: `SEED_USER_PASSWORD=… just cli measure-seconds --server <origin>`.
 *
 * Prints exactly one stdout line: `seconds-to-decision <s.sss> (measured) job <jobId>`. A job that was handed off or
 * has no decision yet is refused with a sentence that names it; any other failure prints
 * `measure-seconds refused: <Tag>` (the tag only). Every refusal sets exit code 1.
 */

import { DEFAULT_SEED_PASSWORD, SeedConfig, type SeedConfigShape } from "@kernel/config/SeedConfig";
import { ServerConfig } from "@kernel/config/ServerConfig";
import { JobId } from "@kernel/domain/ids";
import { signedIn } from "@kernel/sim/sender/client";
import { narrow } from "@kernel/sim/sender/send";
import { Cause, Console, DateTime, Effect, Layer, Redacted, Schema } from "effect";
import { ConfigError } from "effect/Config";
import { FetchHttpClient } from "effect/http";
import { commandArgs } from "../loadCommand.js";

/** An unknown, repeated or valueless flag, a bare word, or a `--job` that is not a UUID v7. */
export class ArgumentsRefused extends Schema.TaggedError<ArgumentsRefused>()("ArgumentsRefused", {}) {}
/** A variable `packages/config` reads did not parse. */
export class ConfigurationRefused extends Schema.TaggedError<ConfigurationRefused>()("ConfigurationRefused", {}) {}
/**
 * No usable password for the operator: the passwords file has no line for the name, or the password is the shared
 * default and `ALLOW_DEFAULT_SEED_PASSWORD` is not true. Refused before any request.
 */
export class PasswordMissing extends Schema.TaggedError<PasswordMissing>()("PasswordMissing", {}) {}
/** The signed-in session's role is not operator. */
export class NotOperator extends Schema.TaggedError<NotOperator>()("NotOperator", {}) {}
/** No row of the `jobs` export is decided. */
export class NoDecidedJob extends Schema.TaggedError<NoDecidedJob>()("NoDecidedJob", {}) {}
/** The job was handed off: a hand-off is not a decision. */
export class HandedOff extends Schema.TaggedError<HandedOff>()("HandedOff", { jobId: Schema.String }) {}
/** The job has no outcome yet. */
export class NoDecisionYet extends Schema.TaggedError<NoDecisionYet>()("NoDecisionYet", { jobId: Schema.String }) {}
/** The job's trace holds a `DecisionIssued` but no `JobReceived`, so there is no start to measure from. */
export class NoJobReceived extends Schema.TaggedError<NoJobReceived>()("NoJobReceived", { jobId: Schema.String }) {}

/** A refusal `secondsOf` gives instead of a number. */
export type SecondsRefusal = HandedOff | NoDecisionYet | NoJobReceived;

/** The seed operator the command signs in as by default (AD-17). */
export const DEFAULT_OPERATOR = "mert.kaya";

const FLAGS = ["job", "operator", "server"] as const;
type Flag = (typeof FLAGS)[number];

/** The options after parsing and defaults. */
export interface MeasureSecondsOptions {
  readonly job: JobId | undefined;
  readonly operator: string;
  readonly server: string | undefined;
}

const isJobId = Schema.is(JobId);

/** Reads `--name value` and `--name=value`. Undefined for anything the command does not take. */
export const parseMeasureSecondsArguments = (argv: ReadonlyArray<string>): MeasureSecondsOptions | undefined => {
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
      // A valueless flag never takes the next flag as its value.
      if (value?.startsWith("--")) return undefined;
    }
    if (!known.has(name) || Object.hasOwn(found, name) || value === undefined || value === "") return undefined;
    found[name as Flag] = value;
  }
  if (found.job !== undefined && !isJobId(found.job)) return undefined;
  return {
    job: found.job as JobId | undefined,
    operator: found.operator ?? DEFAULT_OPERATOR,
    server: found.server,
  };
};

/** A row of the `jobs` export, as far as the pick reads it. */
export interface JobsRow {
  readonly jobId: JobId;
  readonly status: "open" | "decided" | "handed-off";
}

/** The decided job received last: the last `decided` row, since the export lists jobs in record order. */
export const newestDecided = (rows: ReadonlyArray<JobsRow>): JobId | undefined => {
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row?.status === "decided") return row.jobId;
  }
  return undefined;
};

/** An entry of the `trace` export, as far as the measure reads it. */
export interface TraceEntry {
  readonly event: string;
  readonly at: DateTime.Utc;
}

/**
 * The seconds from the job's `JobReceived` to its `DecisionIssued`, from the entries' millisecond stamps; or the
 * refusal: `HandedOff` for a job handed off, `NoDecisionYet` for a job with no outcome, `NoJobReceived` for a trace
 * that holds no start.
 */
export const secondsOf = (jobId: string, entries: ReadonlyArray<TraceEntry>): number | SecondsRefusal => {
  if (entries.some((entry) => entry.event === "HandedOff")) return new HandedOff({ jobId });
  const decided = entries.find((entry) => entry.event === "DecisionIssued");
  if (decided === undefined) return new NoDecisionYet({ jobId });
  const received = entries.find((entry) => entry.event === "JobReceived");
  if (received === undefined) return new NoJobReceived({ jobId });
  return (DateTime.toEpochMillis(decided.at) - DateTime.toEpochMillis(received.at)) / 1000;
};

/** The one line the command prints. */
export const secondsLine = (jobId: string, seconds: number): string =>
  `seconds-to-decision ${seconds.toFixed(3)} (measured) job ${jobId}`;

/** The stderr line of a refusal: the tag, and for a refusal about one job the sentence that names it. */
export const refusalLine = (tag: string, jobId?: string): string => {
  const sentence =
    jobId === undefined
      ? undefined
      : tag === "HandedOff"
        ? `job ${jobId} was handed off: a hand-off is not a decision`
        : tag === "NoDecisionYet"
          ? `job ${jobId} has no DecisionIssued yet`
          : tag === "NoJobReceived"
            ? `job ${jobId} has no JobReceived`
            : undefined;
  return sentence === undefined ? `measure-seconds refused: ${tag}` : `measure-seconds refused: ${tag} (${sentence})`;
};

/**
 * The operator's password from `SeedConfig`, or `PasswordMissing`: no line for the name in the passwords file, or the
 * shared default without `ALLOW_DEFAULT_SEED_PASSWORD=true`. The value is compared, never printed.
 */
export const operatorPassword = (
  seed: SeedConfigShape,
  name: string,
): Effect.Effect<Redacted.Redacted<string>, PasswordMissing> => {
  const password = seed.passwords._tag === "Shared" ? seed.passwords.password : seed.passwords.byName.get(name);
  if (password === undefined) return Effect.fail(new PasswordMissing());
  if (Redacted.value(password) === DEFAULT_SEED_PASSWORD && !seed.allowDefaultPassword) {
    return Effect.fail(new PasswordMissing());
  }
  return Effect.succeed(password);
};

const isConfigError = (error: unknown): error is ConfigError => error instanceof ConfigError;

/** The command over `argv` (the arguments after the command name). Never touches `process`. */
export const runMeasureSeconds = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const options = parseMeasureSecondsArguments(argv);
    if (options === undefined) return yield* new ArgumentsRefused();

    const configs = yield* Effect.all({ seed: SeedConfig, server: ServerConfig }).pipe(
      Effect.provide(Layer.mergeAll(SeedConfig.layer, ServerConfig.layer)),
      Effect.catchIf(isConfigError, () => Effect.fail(new ConfigurationRefused())),
    );
    const password = yield* operatorPassword(configs.seed, options.operator);
    const base = options.server ?? `http://${configs.server.host}:${configs.server.port}`;

    // One sign-in: live sign-ins are throttled.
    const { client, session } = yield* signedIn(base, options.operator, password);
    if (session.role !== "operator") return yield* new NotOperator();

    let jobId = options.job;
    if (jobId === undefined) {
      jobId = newestDecided((yield* narrow(client.recordExport.jobs())).rows);
      if (jobId === undefined) return yield* new NoDecidedJob();
    }
    const trace = yield* narrow(client.recordExport.trace({ params: { jobId } }));
    const seconds = secondsOf(jobId, trace.entries);
    if (typeof seconds !== "number") return yield* Effect.fail(seconds);
    yield* Console.log(secondsLine(jobId, seconds));
  }).pipe(Effect.provide(FetchHttpClient.layer));

/** The tag of a failure or defect, never its message, and the job id a refusal about one job carries. */
const refusalOf = (cause: Cause.Cause<unknown>): string => {
  const squashed = Cause.squash(cause) as { readonly _tag?: unknown; readonly jobId?: unknown };
  const tag = typeof squashed?._tag === "string" ? squashed._tag : "Defect";
  const jobId = typeof squashed?.jobId === "string" ? squashed.jobId : undefined;
  return refusalLine(tag, jobId);
};

export default runMeasureSeconds(commandArgs()).pipe(
  Effect.catchCause((cause) =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.interrupt
      : Console.error(refusalOf(cause)).pipe(
          Effect.andThen(
            Effect.sync(() => {
              process.exitCode = 1;
            }),
          ),
        ),
  ),
);
