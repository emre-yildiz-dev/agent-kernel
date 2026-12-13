/**
 * `just cli receipts` (story 72; REQ-157, REQ-280, REQ-349, REQ-156, REQ-537; INV-3, INV-15, INV-25): loads synthetic
 * receipts into a simulation database through the server, like any other client. As the seed users, it sends the
 * simulation's policy as a `PolicyVersion` (operator) when the settings export's current version hashes differently
 * (story 41, REQ-546: a rerun stores no second version), writes the receipts' right answers to the `sim` schema, posts
 * each receipt as a `Job` (the two employees in turn), waits for each decision or hand-off, and loads the golden set
 * once (30 more receipts and one `Propose` of `goldenSet` by the operator).
 *
 * This command imports neither `@kernel/kernel` nor `@kernel/agents`: it reaches the kernel through the server only
 * (`packages/sim/test/sender/scan.test.ts` holds it to that).
 *
 * Flags, each `--name value` or `--name=value`:
 *
 * - `--count <n>` receipts beyond the golden set (default 100), `--seed <n>` (default 72), `--prefix <A-Z0-9, ≤ 43>`
 *   (default `SIM`; give each run on a database its own: receipt numbers are unique there).
 * - `--server <origin>` (default `http://<HOST>:<PORT>` of the server's configuration), `--wait-seconds <n>` (default
 *   120): how long to wait for the outcomes before printing `pending`.
 * - `--image-out <file>`: generates one receipt, stores its right-answer row, writes its PNG to the file and sends
 *   nothing (story 32's manual check). It still signs in, to date the receipt on the server's working date.
 *
 * Reads `SeedConfig` (the seed users' passwords) and `DbConfig` (the database whose `sim` schema it writes). Prints
 * `policy sent|unchanged`, then one line per receipt, `<receiptNumber> <jobId> accept|reject|handed-off|pending` or `<receiptNumber> refused <Tag>`, then
 * the golden line. Any failure prints `receipts refused: <Tag>` on stderr (the tag only) and sets exit code 1.
 */

import { writeFileSync } from "node:fs";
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
  goldenLine,
  loadGoldenSet,
  outcomeLine,
  policyLine,
  sendPolicyIfChanged,
  sendReceipts,
} from "@kernel/sim/sender/send";
import { Cause, Console, Duration, Effect, Layer, type Redacted, Schema } from "effect";
import { ConfigError } from "effect/Config";
import { FetchHttpClient } from "effect/http";
import { commandArgs } from "../loadCommand.js";

/** An unknown, repeated or valueless flag, a bare word, or a number out of range. */
export class ArgumentsRefused extends Schema.TaggedError<ArgumentsRefused>()("ArgumentsRefused", {}) {}
/** A variable `packages/config` reads did not parse. */
export class ConfigurationRefused extends Schema.TaggedError<ConfigurationRefused>()("ConfigurationRefused", {}) {}
/** The passwords file has no line for a seed user this command signs in as. */
export class SeedPasswordMissing extends Schema.TaggedError<SeedPasswordMissing>()("SeedPasswordMissing", {}) {}
/** The PNG could not be written to `--image-out`. */
export class ImageOutFailed extends Schema.TaggedError<ImageOutFailed>()("ImageOutFailed", {}) {}

/** The seed users this command signs in as (AD-17): one operator and the two employees. */
export const OPERATOR = "mert.kaya";
export const EMPLOYEES = ["ayse.demir", "can.yilmaz"] as const;

const FLAGS = ["count", "seed", "prefix", "server", "wait-seconds", "image-out"] as const;
type Flag = (typeof FLAGS)[number];

/** The options after parsing and defaults. */
export interface ReceiptsOptions {
  readonly count: number;
  readonly seed: number;
  readonly prefix: string;
  readonly server: string | undefined;
  readonly waitSeconds: number;
  readonly imageOut: string | undefined;
}

const MAX_COUNT = 999_999;
const MAX_SEED = 4_294_967_295;
const MAX_WAIT_SECONDS = 86_400;

const integerIn = (text: string | undefined, fallback: number, max: number): number | undefined => {
  if (text === undefined) return fallback;
  if (!/^[0-9]+$/.test(text)) return undefined;
  const value = Number(text);
  return value <= max ? value : undefined;
};

/** Reads `--name value` and `--name=value`. Undefined for anything the command does not take. */
export const parseReceiptsArguments = (argv: ReadonlyArray<string>): ReceiptsOptions | undefined => {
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
  const count = integerIn(found.count, 100, MAX_COUNT);
  const seed = integerIn(found.seed, 72, MAX_SEED);
  const waitSeconds = integerIn(found["wait-seconds"], 120, MAX_WAIT_SECONDS);
  if (count === undefined || seed === undefined || waitSeconds === undefined) return undefined;
  return {
    count,
    seed,
    prefix: found.prefix ?? "SIM",
    server: found.server,
    waitSeconds,
    imageOut: found["image-out"],
  };
};

const isConfigError = (error: unknown): error is ConfigError => error instanceof ConfigError;

/** A pool of its own over `DbConfig`, for the `sim` schema. `Layer.fresh`: the module layers are memoized. */
const simDatabase = Layer.fresh(
  SimRepository.layer.pipe(Layer.provide(Db.layer), Layer.provide(DbLive), Layer.provide(DbConfig.layer)),
);

/** The receipts command over `argv` (the arguments after the command name). Never touches `process`. */
export const runReceipts = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const options = parseReceiptsArguments(argv);
    if (options === undefined) return yield* new ArgumentsRefused();
    // Story 91's note: refused before anything is generated or sent.
    const prefix = yield* checkPrefix(options.prefix);

    const configs = yield* Effect.all({ seed: SeedConfig, server: ServerConfig }).pipe(
      Effect.provide(Layer.mergeAll(SeedConfig.layer, ServerConfig.layer)),
      Effect.catchIf(isConfigError, () => Effect.fail(new ConfigurationRefused())),
    );
    const passwords = configs.seed.passwords;
    const passwordOf = (name: string) =>
      passwords._tag === "Shared" ? Effect.succeed(passwords.password) : passwordFromFile(passwords.byName, name);
    const passwordFromFile = (byName: ReadonlyMap<string, Redacted.Redacted<string>>, name: string) => {
      const password = byName.get(name);
      return password === undefined ? Effect.fail(new SeedPasswordMissing()) : Effect.succeed(password);
    };
    const base = options.server ?? `http://${configs.server.host}:${configs.server.port}`;

    const operator = yield* signedIn(base, OPERATOR, yield* passwordOf(OPERATOR));
    // INV-15: receipts are dated on the server's working date; nothing sent carries a day or a time.
    const from = dateOfWorkingDay(operator.session.anchorDate, operator.session.workingDay);
    const generate = (count: number) =>
      Effect.try({
        try: () => generateReceipts({ seed: options.seed, count, prefix, from, days: 1 }),
        catch: () => new ArgumentsRefused(),
      });

    if (options.imageOut !== undefined) {
      const file = options.imageOut;
      const [receipt] = yield* generate(1);
      if (receipt === undefined) return yield* new ArgumentsRefused();
      yield* Effect.gen(function* () {
        const repository = yield* SimRepository;
        yield* repository.write([receipt.row]);
      }).pipe(Effect.provide(simDatabase));
      yield* Effect.try({ try: () => writeFileSync(file, receipt.image), catch: () => new ImageOutFailed() });
      yield* Console.log(`${receipt.fields.receiptNumber} ${receipt.imageId} ${file}`);
      return;
    }

    const receipts = yield* generate(options.count);
    const [first, second] = yield* Effect.forEach(EMPLOYEES, (name) =>
      Effect.flatMap(passwordOf(name), (password) => signedIn(base, name, password)),
    );
    if (first === undefined || second === undefined) return yield* new ArgumentsRefused();
    const employees = [first.client, second.client] as const;

    // REQ-280: the policy first, so every job is received under it. A refusal ends the run before any Job.
    // REQ-546: only when the current version is another policy.
    yield* Console.log(policyLine(yield* sendPolicyIfChanged(operator.client)));
    yield* Effect.gen(function* () {
      const outcomes = yield* sendReceipts({
        employees,
        receipts,
        wait: Duration.seconds(options.waitSeconds),
      });
      for (const outcome of outcomes) yield* Console.log(outcomeLine(outcome));
      const golden = yield* loadGoldenSet({
        operator: operator.client,
        employees,
        golden: { seed: options.seed, prefix, from },
      });
      yield* Console.log(goldenLine(golden));
    }).pipe(Effect.provide(simDatabase));
  }).pipe(Effect.provide(FetchHttpClient.layer));

/** The tag of a failure or defect, never its message. */
const tagOf = (cause: Cause.Cause<unknown>): string => {
  const squashed = Cause.squash(cause) as { readonly _tag?: unknown };
  return typeof squashed?._tag === "string" ? squashed._tag : "Defect";
};

export default runReceipts(commandArgs()).pipe(
  Effect.catchCause((cause) =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.interrupt
      : Console.error(`receipts refused: ${tagOf(cause)}`).pipe(
          Effect.andThen(
            Effect.sync(() => {
              process.exitCode = 1;
            }),
          ),
        ),
  ),
);
