/**
 * `just cli day` (story 41; REQ-173, REQ-174, REQ-546; INV-3, INV-15, INV-16, INV-17): runs one simulated working day
 * through the server, like any other client. As the seed users (the operator `mert.kaya`, the two employees, the
 * finance user `zeynep.arslan`), on the server's working day D:
 *
 * 1. sends the simulation's policy when the current version hashes differently (`policy sent|unchanged` is not
 *    printed; the record shows it);
 * 2. generates `--count` receipts dated on D's date, prefix `<prefix>D<D>`, seed `--seed + D`, writes their right
 *    answers to the `sim` schema, posts them and waits for their outcomes;
 * 3. loads the golden set once (prefix `<prefix>`);
 * 4. with `--being-earned true` (the default), names the kinds of the day's receipts as being earned, once, when the
 *    setting is empty;
 * 5. advances the working day, which closes D;
 * 6. polls finance's queue until D is closed (`dayClosed`), else fails `QueueNotSeen`;
 * 7. judges every open row (of every day) from the right answers as finance.
 *
 * It prints `day <D> drawn <n> verdicts <m>`: n is the number of open rows of day D, m the number of those rows whose
 * verdict the server accepted in this run (open rows of earlier days are judged too, but not counted). A row with no right answer is not sent and fails the command `RightAnswerMissing` after
 * the rest are judged; a refused verdict fails it with the refusal's tag, after the line.
 *
 * This command imports neither `@kernel/kernel` nor `@kernel/agents` (`packages/sim/test/sender/scan.test.ts`), and
 * nothing it sends carries a working day or a time (INV-15).
 *
 * Flags, each `--name value` or `--name=value`: `--count <n>` (default 20), `--seed <n>` (default 41), `--prefix
 * <A-Z0-9>` (default `DAY`), `--server <origin>`, `--wait-seconds <n>` (default 420: the five-minute catch-up tick
 * plus margin; it bounds both the outcome wait and the queue poll), `--being-earned true|false` (default true).
 *
 * Any failure prints `day refused: <Tag>` on stderr (the tag only) and sets exit code 1.
 */
import { DbConfig } from "@kernel/config/DbConfig";
import { SeedConfig } from "@kernel/config/SeedConfig";
import { ServerConfig } from "@kernel/config/ServerConfig";
import { Db } from "@kernel/db/Db";
import { DbLive } from "@kernel/db/DbLive";
import { dateOfWorkingDay } from "@kernel/domain/workingDay";
import { awaitDrawnDay, nameKindsBeingEarned } from "@kernel/sim/finance/day";
import { judgeQueue } from "@kernel/sim/finance/judge";
import { generateReceipts } from "@kernel/sim/receipts/generate";
import { SimRepository } from "@kernel/sim/receipts/repository";
import { signedIn } from "@kernel/sim/sender/client";
import { checkPrefix, loadGoldenSet, narrow, sendPolicyIfChanged, sendReceipts } from "@kernel/sim/sender/send";
import { Cause, Console, Duration, Effect, Layer, type Redacted, Schema } from "effect";
import { ConfigError } from "effect/Config";
import { FetchHttpClient } from "effect/http";
import { commandArgs } from "../loadCommand.js";

/** An unknown, repeated or valueless flag, a bare word, or a value out of range. Working day 0, the simulation's seed day, is a day like any other. */
export class ArgumentsRefused extends Schema.TaggedError<ArgumentsRefused>()("ArgumentsRefused", {}) {}
/** A variable `packages/config` reads did not parse. */
export class ConfigurationRefused extends Schema.TaggedError<ConfigurationRefused>()("ConfigurationRefused", {}) {}
/** The passwords file has no line for a seed user this command signs in as. */
export class SeedPasswordMissing extends Schema.TaggedError<SeedPasswordMissing>()("SeedPasswordMissing", {}) {}
/** An open row's image has no right answer in the `sim` schema: it was not judged. */
export class RightAnswerMissing extends Schema.TaggedError<RightAnswerMissing>()("RightAnswerMissing", {}) {}

/** The seed users this command signs in as (AD-17). */
export const OPERATOR = "mert.kaya";
export const EMPLOYEES = ["ayse.demir", "can.yilmaz"] as const;
export const FINANCE = "zeynep.arslan";

const FLAGS = ["count", "seed", "prefix", "server", "wait-seconds", "being-earned"] as const;
type Flag = (typeof FLAGS)[number];

/** The options after parsing and defaults. */
export interface DayOptions {
  readonly count: number;
  readonly seed: number;
  readonly prefix: string;
  readonly server: string | undefined;
  readonly waitSeconds: number;
  readonly beingEarned: boolean;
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

const booleanOf = (text: string | undefined, fallback: boolean): boolean | undefined =>
  text === undefined ? fallback : text === "true" ? true : text === "false" ? false : undefined;

/** Reads `--name value` and `--name=value`. Undefined for anything the command does not take. */
export const parseDayArguments = (argv: ReadonlyArray<string>): DayOptions | undefined => {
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
  const count = integerIn(found.count, 20, MAX_COUNT);
  const seed = integerIn(found.seed, 41, MAX_SEED);
  const waitSeconds = integerIn(found["wait-seconds"], 420, MAX_WAIT_SECONDS);
  const beingEarned = booleanOf(found["being-earned"], true);
  if (count === undefined || seed === undefined || waitSeconds === undefined || beingEarned === undefined) {
    return undefined;
  }
  return { count, seed, prefix: found.prefix ?? "DAY", server: found.server, waitSeconds, beingEarned };
};

/** `day <D> drawn <n> verdicts <m>`. */
export const dayLine = (day: number, drawn: number, verdicts: number): string =>
  `day ${day} drawn ${drawn} verdicts ${verdicts}`;

const isConfigError = (error: unknown): error is ConfigError => error instanceof ConfigError;

/** A pool of its own over `DbConfig`, for the `sim` schema. `Layer.fresh`: the module layers are memoized. */
const simDatabase = Layer.fresh(
  SimRepository.layer.pipe(Layer.provide(Db.layer), Layer.provide(DbLive), Layer.provide(DbConfig.layer)),
);

/** The day command over `argv` (the arguments after the command name). Never touches `process`. */
export const runDay = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const options = parseDayArguments(argv);
    if (options === undefined) return yield* new ArgumentsRefused();
    const prefix = yield* checkPrefix(options.prefix);

    const configs = yield* Effect.all({ seed: SeedConfig, server: ServerConfig }).pipe(
      Effect.provide(Layer.mergeAll(SeedConfig.layer, ServerConfig.layer)),
      Effect.catchIf(isConfigError, () => Effect.fail(new ConfigurationRefused())),
    );
    const passwords = configs.seed.passwords;
    const passwordFromFile = (byName: ReadonlyMap<string, Redacted.Redacted<string>>, name: string) => {
      const password = byName.get(name);
      return password === undefined ? Effect.fail(new SeedPasswordMissing()) : Effect.succeed(password);
    };
    const passwordOf = (name: string) =>
      passwords._tag === "Shared" ? Effect.succeed(passwords.password) : passwordFromFile(passwords.byName, name);
    const signIn = (name: string) => Effect.flatMap(passwordOf(name), (password) => signedIn(base, name, password));
    const base = options.server ?? `http://${configs.server.host}:${configs.server.port}`;

    const operator = yield* signIn(OPERATOR);
    // INV-15: the day is the server's; the receipts are dated on its date, and nothing sent names it.
    const day = operator.session.workingDay;
    const dayPrefix = yield* checkPrefix(`${prefix}D${day}`);
    const daySeed = options.seed + day;
    if (daySeed > MAX_SEED) return yield* new ArgumentsRefused();
    const from = dateOfWorkingDay(operator.session.anchorDate, day);
    const receipts = yield* Effect.try({
      try: () => generateReceipts({ seed: daySeed, count: options.count, prefix: dayPrefix, from, days: 1 }),
      catch: () => new ArgumentsRefused(),
    });

    const [first, second] = yield* Effect.forEach(EMPLOYEES, signIn);
    if (first === undefined || second === undefined) return yield* new ArgumentsRefused();
    const employees = [first.client, second.client] as const;
    const finance = yield* signIn(FINANCE);
    const wait = Duration.seconds(options.waitSeconds);

    // REQ-546: the policy first, and only when it changed, so every job is received under it.
    yield* sendPolicyIfChanged(operator.client);
    yield* Effect.gen(function* () {
      // A refused Job ends the day before the advance: a day of partly refused input is not a simulated day.
      const outcomes = yield* sendReceipts({ employees, receipts, wait });
      const refusedJob = outcomes.find((outcome) => outcome._tag === "Refused");
      if (refusedJob !== undefined) return yield* Effect.fail({ _tag: refusedJob.refusal });
      yield* loadGoldenSet({ operator: operator.client, employees, golden: { seed: options.seed, prefix, from } });
      if (options.beingEarned) {
        yield* nameKindsBeingEarned(
          operator.client,
          receipts.map((receipt) => receipt.row.kind),
        );
      }
      yield* narrow(
        operator.client.inbox.operatorChange({
          payload: { _tag: "AdvanceWorkingDay", why: "The simulated week ends its working day." },
        }),
      );
      const queue = yield* awaitDrawnDay(finance.client, day, wait);
      const judged = yield* judgeQueue({ finance: finance.client, rows: queue.rows });

      const drawn = queue.rows.filter((row) => row.workingDay === day).length;
      // REQ-174: both counts are of day D's rows; an earlier day's row left open is judged too, but not counted here.
      const verdicts = judged.filter((row) => row._tag === "Accepted" && row.workingDay === day).length;
      yield* Console.log(dayLine(day, drawn, verdicts));

      const refused = judged.find((row) => row._tag === "Refused");
      if (refused !== undefined) return yield* Effect.fail({ _tag: refused.refusal });
      if (judged.some((row) => row._tag === "Unknown")) return yield* new RightAnswerMissing();
    }).pipe(Effect.provide(simDatabase));
  }).pipe(Effect.provide(FetchHttpClient.layer));

/** The tag of a failure or defect, never its message. */
const tagOf = (cause: Cause.Cause<unknown>): string => {
  const squashed = Cause.squash(cause) as { readonly _tag?: unknown };
  return typeof squashed?._tag === "string" ? squashed._tag : "Defect";
};

export default runDay(commandArgs()).pipe(
  Effect.catchCause((cause) =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.interrupt
      : Console.error(`day refused: ${tagOf(cause)}`).pipe(
          Effect.andThen(
            Effect.sync(() => {
              process.exitCode = 1;
            }),
          ),
        ),
  ),
);
