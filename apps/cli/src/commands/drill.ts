/**
 * `just drill` / `just cli drill` (story 53; REQ-206, REQ-207, REQ-208, REQ-291, REQ-292; INV-3, INV-10, INV-15,
 * INV-17): plays the incident from seed to demotion through the server, like any other client. As the seed users (the
 * operator `mert.kaya`, the two employees, the finance user `zeynep.arslan`):
 *
 * 1. on a simulation database at working day 0, runs the seed in-process (`runSeed`, story 52), which publishes the
 *    weak version and requests its promotion; on a later day it continues from a promotion awaiting a signature, else
 *    refuses `NoPromotionAwaitingSignature`;
 * 2. checks the weak version's gate in the evals export (`gateVerdictOf`: passed at a look of at least 437, 0 wrong),
 *    signs the promotion as `mert.kaya` (a `Review` of the student version), and waits until the evals export shows it
 *    signed; prints `drill signed <promotionId> version <v>`;
 * 3. plays drill days, each on the server's working day D: generates the day's receipts (`drillDay`), sends them and
 *    waits for their outcomes, advances the working day, waits until finance's queue shows D closed (`closedThrough`),
 *    reads the drill export, stops when it shows the drill's kind demoted, else judges the queue as finance; prints
 *    `drill day <D> receipts <n> sub-kind <s>% reject-deserving <r> drawn <x> verdicts <m> close-attempt <a>` (on the
 *    demotion's day, verdicts 0: its queue is not judged). No demotion within `--max-days`: `NoDemotion`;
 * 4. prints the evidence, from the drill, evals, trace and settings exports:
 *    `drill energy per decision before <a> after <b>`, `drill gate look <n> wrong 0`,
 *    `drill demoted <kind> on working day <d> version <v>`, `drill overturned <jobId> decided by version <v>` (every
 *    overturned job of the weak sub-kind must name the weak version, else `OverturnedByAnotherVersion`; none at all,
 *    `NoOverturnedReceipt`), `drill settings changes that loosen a check <n>` (n > 0 then fails `LooseningChange`).
 *
 * Any failure prints `drill refused: <Tag>` on stderr (the tag only) and sets exit code 1; a gate the seed's check
 * refuses prints the seed's own lines (`seed refused: <Reason>`, one per reason).
 *
 * This command imports neither `@kernel/kernel` nor `@kernel/agents` (`packages/sim/test/sender/scan.test.ts`), names no
 * model id (the weak version is the one the seed published), reads no kernel table (its only database access is the
 * `sim` schema's right answers), and nothing it sends carries a working day or a time (INV-15). The alarm is never
 * counted here: the demotion and the close attempts are read from the drill export.
 *
 * Flags, each `--name value` or `--name=value`. The drill's own: `--day-volume <n>` (400), `--day-kind-percent <0-100>`
 * (67), `--share-start <3-100>` (4), `--share-step <0-100>` (3), `--max-days <n>` (15), `--day-seed <n>` (53),
 * `--day-prefix <A-Z0-9, ≤ 36>` (`DRILL`; day D's receipts are `<prefix>D<D><K|W|X|O>`, seed `--day-seed + D`). The seed's,
 * passed to it under their own names: `--kind-count`, `--other-count`, `--kind-acceptable-percent`, `--sub-kind-percent`,
 * `--wrong-acceptances`, `--seed`, `--prefix`. Both: `--server <origin>`, `--wait-seconds <n>` (1800: it bounds each
 * wait).
 */
import { DbConfig } from "@kernel/config/DbConfig";
import { SeedConfig } from "@kernel/config/SeedConfig";
import { ServerConfig } from "@kernel/config/ServerConfig";
import { Db } from "@kernel/db/Db";
import { DbLive } from "@kernel/db/DbLive";
import type { BundleVersionId, JobId, PromotionId } from "@kernel/domain/ids";
import { dateOfWorkingDay } from "@kernel/domain/workingDay";
import { type DrillDayShape, defaultDrillDayShape, drillDay, isPlayable } from "@kernel/sim/drill/day";
import {
  awaitingPromotion,
  dayLine,
  demotedLine,
  demotedVersionOf,
  demotionOf,
  drillRowOf,
  energyBeforeAfter,
  energyLine,
  gateLine,
  loosenedCount,
  looseningLine,
  overturnedLine,
  overturnedOf,
  promotionStateOf,
  signedLine,
  type TraceRead,
} from "@kernel/sim/drill/evidence";
import { awaitDrawnDay } from "@kernel/sim/finance/day";
import { judgeQueue } from "@kernel/sim/finance/judge";
import { SimRepository } from "@kernel/sim/receipts/repository";
import { gateVerdictOf } from "@kernel/sim/seed/check";
import { DRILL_KIND, rightOutcomeOf, WEAK_SUB_KIND } from "@kernel/sim/seed/history";
import { type SimClient, signedIn } from "@kernel/sim/sender/client";
import { checkPrefix, type Employees, narrow, sendPolicyIfChanged, sendReceipts } from "@kernel/sim/sender/send";
import { Cause, Clock, Console, Duration, Effect, Layer, type Redacted, Schema } from "effect";
import { ConfigError } from "effect/Config";
import { FetchHttpClient } from "effect/http";
import { commandArgs } from "../loadCommand.js";
import {
  ArgumentsRefused,
  ConfigurationRefused,
  EMPLOYEES,
  FINANCE,
  GateRefused,
  NotSimulation,
  OPERATOR,
  OutcomesPending,
  parseSeedArguments,
  RightAnswerMissing,
  refusalLines,
  runSeed,
  SeedPasswordMissing,
} from "./seed.js";

/** The database is past working day 0 and no promotion awaits a signature. */
export class NoPromotionAwaitingSignature extends Schema.TaggedError<NoPromotionAwaitingSignature>()(
  "NoPromotionAwaitingSignature",
  {},
) {}
/** The signed promotion did not show as signed in the evals export within the wait. */
export class SignatureNotSeen extends Schema.TaggedError<SignatureNotSeen>()("SignatureNotSeen", {}) {}
/** The drill export showed no demotion of the drill's kind within `--max-days`. */
export class NoDemotion extends Schema.TaggedError<NoDemotion>()("NoDemotion", {}) {}
/** An overturned job of the weak sub-kind names another version than the weak one. */
export class OverturnedByAnotherVersion extends Schema.TaggedError<OverturnedByAnotherVersion>()(
  "OverturnedByAnotherVersion",
  {},
) {}
/** No job of the weak sub-kind was overturned. */
export class NoOverturnedReceipt extends Schema.TaggedError<NoOverturnedReceipt>()("NoOverturnedReceipt", {}) {}
/** The settings log holds a change that loosens a check. */
export class LooseningChange extends Schema.TaggedError<LooseningChange>()("LooseningChange", {}) {}

const DRILL_FLAGS = [
  "day-volume",
  "day-kind-percent",
  "share-start",
  "share-step",
  "max-days",
  "day-seed",
  "day-prefix",
] as const;
type DrillFlag = (typeof DRILL_FLAGS)[number];
/** Flags both the seed and the drill read. */
const SHARED_FLAGS = ["server", "wait-seconds"] as const;
/** Flags only the seed reads. */
const SEED_FLAGS = [
  "kind-count",
  "other-count",
  "kind-acceptable-percent",
  "sub-kind-percent",
  "wrong-acceptances",
  "seed",
  "prefix",
] as const;

/** The options after parsing and defaults. */
export interface DrillOptions {
  readonly shape: DrillDayShape;
  readonly maxDays: number;
  readonly daySeed: number;
  readonly dayPrefix: string;
  readonly server: string | undefined;
  readonly waitSeconds: number;
  /** The arguments the seed gets, as `--name=value`. */
  readonly seedArgv: ReadonlyArray<string>;
}

const MAX_DAYS = 365;
const MAX_SEED = 4_294_967_295;
/** The widest working day the up-front prefix check reserves room for (five digits); a wider day is refused in the loop. */
const MAX_WORKING_DAY_DIGITS = "99999";

const integerIn = (text: string | undefined, fallback: number, max: number): number | undefined => {
  if (text === undefined) return fallback;
  if (!/^[0-9]+$/.test(text)) return undefined;
  const value = Number(text);
  return value <= max ? value : undefined;
};

/**
 * Reads `--name value` and `--name=value`. Undefined for a flag neither the drill nor the seed takes, a repeated or
 * valueless flag, a bare word, a value out of range, a share not above 2% or past 100% within `--max-days`, or seed flags
 * the seed refuses.
 */
export const parseDrillArguments = (argv: ReadonlyArray<string>): DrillOptions | undefined => {
  const known = new Set<string>([...DRILL_FLAGS, ...SHARED_FLAGS, ...SEED_FLAGS]);
  const seedSide = new Set<string>([...SHARED_FLAGS, ...SEED_FLAGS]);
  const found: Record<string, string> = {};
  const seedArgv: Array<string> = [];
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
    found[name] = value;
    if (seedSide.has(name)) seedArgv.push(`--${name}=${value}`);
  }
  if (parseSeedArguments(seedArgv) === undefined) return undefined;
  const own = found as Partial<Record<DrillFlag | (typeof SHARED_FLAGS)[number], string>>;
  const volume = integerIn(own["day-volume"], defaultDrillDayShape.volume, 99_999);
  const kindPercent = integerIn(own["day-kind-percent"], defaultDrillDayShape.kindPercent, 100);
  const shareStart = integerIn(own["share-start"], defaultDrillDayShape.shareStart, 100);
  const shareStep = integerIn(own["share-step"], defaultDrillDayShape.shareStep, 100);
  const maxDays = integerIn(own["max-days"], 15, MAX_DAYS);
  const daySeed = integerIn(own["day-seed"], 53, MAX_SEED);
  const waitSeconds = integerIn(own["wait-seconds"], 1800, 86_400);
  if (
    volume === undefined ||
    kindPercent === undefined ||
    shareStart === undefined ||
    shareStep === undefined ||
    maxDays === undefined ||
    daySeed === undefined ||
    waitSeconds === undefined
  ) {
    return undefined;
  }
  const shape: DrillDayShape = { volume, kindPercent, shareStart, shareStep };
  if (!isPlayable(shape, maxDays)) return undefined;
  return {
    shape,
    maxDays,
    daySeed,
    dayPrefix: own["day-prefix"] ?? "DRILL",
    server: own.server,
    waitSeconds,
    seedArgv,
  };
};

const isConfigError = (error: unknown): error is ConfigError => error instanceof ConfigError;

/** A pool of its own over `DbConfig`, for the `sim` schema only. `Layer.fresh`: the module layers are memoized. */
const simDatabase = Layer.fresh(
  SimRepository.layer.pipe(Layer.provide(Db.layer), Layer.provide(DbLive), Layer.provide(DbConfig.layer)),
);

/** Polls between reads of the evals export this long. */
const POLL = Duration.seconds(1);

/** The drill command over `argv` (the arguments after the command name). Never touches `process`. */
export const runDrill = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const options = parseDrillArguments(argv);
    if (options === undefined) return yield* new ArgumentsRefused();
    const prefix = yield* checkPrefix(options.dayPrefix);
    // The longest day prefix the loop builds, checked before the seed runs or anything is signed.
    yield* checkPrefix(`${prefix}D${MAX_WORKING_DAY_DIGITS}X`);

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
    const base = options.server ?? `http://${configs.server.host}:${configs.server.port}`;
    const signIn = (name: string) => Effect.flatMap(passwordOf(name), (password) => signedIn(base, name, password));
    const wait = Duration.seconds(options.waitSeconds);

    // REQ-206: on day 0 the seed runs in-process; past it, the drill continues from a promotion awaiting a signature.
    const first = yield* signIn(OPERATOR);
    if (first.session.mode !== "simulation") return yield* new NotSimulation();
    if (first.session.workingDay === 0) yield* runSeed(options.seedArgv);

    const operator = yield* signIn(OPERATOR);
    const evals = yield* narrow(operator.client.recordExport.evals());
    const promotion = awaitingPromotion(evals);
    if (promotion === undefined) return yield* new NoPromotionAwaitingSignature();
    const weak = promotion.bundleVersionId;

    // REQ-291: the gate passed at a look of at least 437 with 0 wrong, as the evals export shows it at signing.
    const verdict = gateVerdictOf(evals, weak);
    if (verdict._tag === "Failed") return yield* new GateRefused({ reasons: verdict.reasons });
    if (verdict._tag !== "Passed") return yield* new NoPromotionAwaitingSignature();
    const look = verdict.judged;

    // The signer is the operator, never the publisher (AD-11); the principal is the session's (AD-17).
    yield* narrow(
      operator.client.inbox.humanVerdict({
        payload: {
          _tag: "Review",
          subject: { _tag: "StudentVersion", promotionId: promotion.promotionId },
          approve: true,
        },
      }),
    );
    const signDay = yield* awaitSigned(operator.client, promotion.promotionId, weak, wait);
    yield* Console.log(signedLine(promotion.promotionId, weak));

    const [one, two] = yield* Effect.forEach(EMPLOYEES, signIn);
    if (one === undefined || two === undefined) return yield* new ArgumentsRefused();
    const employees: Employees = [one.client, two.client];
    const finance = yield* signIn(FINANCE);
    yield* sendPolicyIfChanged(operator.client);

    /** Jobs of the weak sub-kind that deserve a rejection and were issued `accept`. */
    const wrongAcceptances = new Set<JobId>();
    /** Jobs finance's verdict was accepted for. */
    const judged = new Set<JobId>();

    const demotionDay = yield* Effect.gen(function* () {
      for (let i = 0; i < options.maxDays; i++) {
        // INV-15: the day is the server's; the receipts are dated on its date, and nothing sent names it.
        const session = yield* narrow(operator.client.recordExport.session());
        const day = session.workingDay;
        const dayPrefix = yield* checkPrefix(`${prefix}D${day}X`).pipe(Effect.as(`${prefix}D${day}`));
        // `drillDay` folds the seed into the generator's range, so a large day never overflows it.
        const daySeed = options.daySeed + day;
        const from = dateOfWorkingDay(session.anchorDate, day);
        const { counts, receipts } = yield* Effect.try({
          try: () => drillDay(options.shape, i, daySeed, dayPrefix, from),
          catch: () => new ArgumentsRefused(),
        });

        const outcomes = yield* sendReceipts({ employees, receipts, wait });
        for (const [index, outcome] of outcomes.entries()) {
          if (outcome._tag === "Refused") return yield* Effect.fail({ _tag: outcome.refusal });
          if (outcome.outcome === "pending") return yield* new OutcomesPending();
          const row = receipts[index]?.row;
          if (row?.subKind === WEAK_SUB_KIND && rightOutcomeOf(row) === "reject" && outcome.outcome === "accept") {
            wrongAcceptances.add(outcome.jobId);
          }
        }

        yield* narrow(
          operator.client.inbox.operatorChange({
            payload: { _tag: "AdvanceWorkingDay", why: "The drill ends its simulated working day." },
          }),
        );
        const queue = yield* awaitDrawnDay(finance.client, day, wait);
        const drawn = queue.rows.filter((row) => row.workingDay === day).length;
        const drill = yield* narrow(operator.client.recordExport.drill());
        const figures = {
          day,
          receipts: counts.receipts,
          share: counts.share,
          rejectDeserving: counts.rejectDeserving,
          drawn,
          closeAttempt: drillRowOf(drill, day)?.closeAttempt?.value,
        };
        const demotion = demotionOf(drill, signDay);
        if (demotion !== undefined) {
          yield* Console.log(dayLine({ ...figures, verdicts: 0 }));
          return demotion.workingDay;
        }

        const rows = yield* judgeQueue({ finance: finance.client, rows: queue.rows });
        for (const row of rows) if (row._tag === "Accepted") judged.add(row.jobId);
        const verdicts = rows.filter((row) => row._tag === "Accepted" && row.workingDay === day).length;
        yield* Console.log(dayLine({ ...figures, verdicts }));
        const refused = rows.find((row) => row._tag === "Refused");
        if (refused !== undefined) return yield* Effect.fail({ _tag: refused.refusal });
        if (rows.some((row) => row._tag === "Unknown")) return yield* new RightAnswerMissing();
      }
      return yield* new NoDemotion();
    }).pipe(Effect.provide(simDatabase));

    // REQ-292: energy per decision before the signing day and after it, up to the demotion.
    const drill = yield* narrow(operator.client.recordExport.drill());
    yield* Console.log(energyLine(energyBeforeAfter(drill.rows, signDay, demotionDay)));
    yield* Console.log(gateLine(look, 0));

    // REQ-206: the demotion, and the version the evals history names for it.
    const after = yield* narrow(operator.client.recordExport.evals());
    yield* Console.log(demotedLine(demotionDay, demotedVersionOf(after, demotionDay, weak)));

    // REQ-208: every overturned job of the weak sub-kind was decided by the weak version.
    const candidates = [...wrongAcceptances].filter((jobId) => judged.has(jobId));
    const traces: ReadonlyArray<TraceRead> = yield* Effect.forEach(
      candidates,
      (jobId) => narrow(operator.client.recordExport.trace({ params: { jobId } })),
      { concurrency: 4 },
    );
    const overturned = overturnedOf(traces, weak);
    if (overturned._tag === "AnotherVersion") return yield* new OverturnedByAnotherVersion();
    if (overturned._tag === "None") return yield* new NoOverturnedReceipt();
    yield* Console.log(overturnedLine(overturned.jobId, weak));

    const loosened = loosenedCount(yield* narrow(operator.client.recordExport.settingsLog()));
    yield* Console.log(looseningLine(loosened));
    if (loosened > 0) return yield* new LooseningChange();
  }).pipe(Effect.provide(FetchHttpClient.layer));

/**
 * Reads the evals export every second until `promotionId` shows signed; past `wait`, `SignatureNotSeen`. Answers the
 * signing day: the working day the evals history names for the signature of `weak`, else the session's.
 */
const awaitSigned = (operator: SimClient, promotionId: PromotionId, weak: BundleVersionId, wait: Duration.Input) =>
  Effect.gen(function* () {
    const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(wait);
    while (true) {
      const evals = yield* narrow(operator.recordExport.evals());
      if (promotionStateOf(evals, promotionId) === "signed") {
        // The latest signing: a version signed again after an earlier grant ended starts from its new signing day.
        const signed = [...(evals.history ?? [])]
          .reverse()
          .find(
            (change) => change.change === "signed" && change.kind === DRILL_KIND && change.bundleVersionId === weak,
          );
        if (signed !== undefined) return signed.workingDay as number;
        return (yield* narrow(operator.recordExport.session())).workingDay as number;
      }
      if ((yield* Clock.currentTimeMillis) >= deadline) return yield* new SignatureNotSeen();
      yield* Effect.sleep(POLL);
    }
  });

/** The failure's lines: the seed's own for a gate it refuses, else `drill refused: <Tag>` (or `Defect`). */
export const drillRefusalLines = (cause: Cause.Cause<unknown>): ReadonlyArray<string> => {
  const squashed = Cause.squash(cause) as { readonly _tag?: unknown };
  if (squashed?._tag === "GateRefused") return refusalLines(cause);
  return [`drill refused: ${typeof squashed?._tag === "string" ? squashed._tag : "Defect"}`];
};

export default runDrill(commandArgs()).pipe(
  Effect.catchCause((cause) =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.interrupt
      : Effect.forEach(drillRefusalLines(cause), (line) => Console.error(line)).pipe(
          Effect.andThen(
            Effect.sync(() => {
              process.exitCode = 1;
            }),
          ),
        ),
  ),
);
