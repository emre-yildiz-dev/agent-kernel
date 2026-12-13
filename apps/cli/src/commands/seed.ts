/**
 * `just seed` / `just cli seed` (story 52; REQ-203, REQ-204, REQ-205, REQ-290, REQ-554, REQ-555; INV-3, INV-10,
 * INV-15, INV-17): loads a judged history into a new simulation database through the server, like any other client,
 * in which a weak student version passes the gate at the first look. As the seed users (the operator `mert.kaya`, the
 * operator `elif.sahin` who publishes, the two employees, the finance user `zeynep.arslan`):
 *
 * 1. refuses, right after the operator's sign-in and before anything is sent, a database that is not in simulation
 *    (`NotSimulation`), not on working day 0 (`NotWorkingDayZero`), that holds another bundle version than the
 *    bootstrap's (`BundleAlreadyPublished`), or whose live student is not scripted (`StudentNotScripted`);
 * 2. prints the composition (`seed receipts 700 kind 600 acceptable ~540 sub-kind 12 acceptable 12`);
 * 3. sends the simulation's policy when it changed, raises `queueCapacity` to every receipt it sends when it is lower
 *    (a `Propose` that tightens, so it applies at once), and names the drill's kind as being earned;
 * 4. sends the warm-up (one receipt per merchant) and waits for its outcomes, loads the golden set, then sends the
 *    bulk and waits; a refused job, or one without an outcome in time, ends the run before the day closes;
 * 5. advances the working day, waits until day 0 is closed, and judges the queue as finance;
 * 6. as `elif.sahin`, publishes the weak version: the live version's scripted model with the weak profile, the live
 *    version's memory, the pack's default instructions and values, and up to five examples (judged jobs of the kind's
 *    main sub-kind whose issued outcome is the right one); then requests its promotion. It never signs: the drill
 *    (story 53) signs as `mert.kaya`;
 * 7. as `zeynep.arslan`, reviews the teacher's precedent proposals (story 108, `seedMemory.ts`): approves most,
 *    refuses one, leaves some pending, drives the largest kind past capacity so one merge commits, and prints
 *    `seed memory approved <a> refused <r> pending <p> merges <m>`;
 * 8. reads the evals export until the promotion has left `replaying`, and checks the gate (`gateVerdictOf`).
 *
 * It prints `seed judged acceptances <n> wrong 0` (n: the judged acceptances at the look the gate passed). When the
 * gate counts a wrong acceptance or too few judged acceptances, it prints `seed refused: <Reason>` on stderr for EVERY
 * reason and sets exit code 1. Any other failure prints `seed refused: <Tag>` (the tag only) and sets exit code 1.
 *
 * This command imports neither `@kernel/kernel` nor `@kernel/agents` (`packages/sim/test/sender/scan.test.ts`), names
 * no model id (the weak one is derived from the live version's), and nothing it sends carries a working day or a time.
 *
 * Flags, each `--name value` or `--name=value`: `--kind-count <n>` (600), `--other-count <n>` (100),
 * `--kind-acceptable-percent <0-100>` (90), `--sub-kind-percent <0-100>` (2), `--wrong-acceptances <n>` (0),
 * `--seed <n>` (52), `--prefix <A-Z0-9>` (`SEED`), `--server <origin>`, `--wait-seconds <n>` (1800: it bounds each wait:
 * the outcomes, the day's close, and the promotion's replays).
 */
import { DbConfig } from "@kernel/config/DbConfig";
import { SeedConfig } from "@kernel/config/SeedConfig";
import { ServerConfig } from "@kernel/config/ServerConfig";
import { Db } from "@kernel/db/Db";
import { DbLive } from "@kernel/db/DbLive";
import type { BundleVersionId, JobId } from "@kernel/domain/ids";
import { dateOfWorkingDay } from "@kernel/domain/workingDay";
import { bundleValues, instructions } from "@kernel/receipts/defaults";
import { awaitDrawnDay, nameKindsBeingEarned } from "@kernel/sim/finance/day";
import { judgeQueue } from "@kernel/sim/finance/judge";
import type { SyntheticReceipt } from "@kernel/sim/receipts/generate";
import { SimRepository } from "@kernel/sim/receipts/repository";
import { gateVerdictOf } from "@kernel/sim/seed/check";
import {
  compositionLine,
  compositionOf,
  DRILL_KIND,
  defaultShape,
  MAIN_SUB_KIND,
  rightOutcomeOf,
  type SeedShape,
  seedHistory,
} from "@kernel/sim/seed/history";
import { weakModelOf } from "@kernel/sim/seed/weakVersion";
import { type SimClient, signedIn } from "@kernel/sim/sender/client";
import { GOLDEN_SIZE } from "@kernel/sim/sender/golden";
import {
  checkPrefix,
  type Employees,
  loadGoldenSet,
  narrow,
  sendPolicyIfChanged,
  sendReceipts,
} from "@kernel/sim/sender/send";
import { Cause, Clock, Console, Duration, Effect, Layer, type Redacted, Schema } from "effect";
import { ConfigError } from "effect/Config";
import { FetchHttpClient } from "effect/http";
import { commandArgs } from "../loadCommand.js";
import { memoryLine, reviewMemory } from "../seedMemory.js";

/** An unknown, repeated or valueless flag, a bare word, or a value out of range. */
export class ArgumentsRefused extends Schema.TaggedError<ArgumentsRefused>()("ArgumentsRefused", {}) {}
/** A variable `packages/config` reads did not parse. */
export class ConfigurationRefused extends Schema.TaggedError<ConfigurationRefused>()("ConfigurationRefused", {}) {}
/** The passwords file has no line for a seed user this command signs in as. */
export class SeedPasswordMissing extends Schema.TaggedError<SeedPasswordMissing>()("SeedPasswordMissing", {}) {}
/** REQ-555: the database is in live mode. */
export class NotSimulation extends Schema.TaggedError<NotSimulation>()("NotSimulation", {}) {}
/** REQ-555: the database's working day is not 0, the simulation's seed day. */
export class NotWorkingDayZero extends Schema.TaggedError<NotWorkingDayZero>()("NotWorkingDayZero", {}) {}
/** The database holds a bundle version beside the bootstrap's: it was seeded, or a version was published. */
export class BundleAlreadyPublished extends Schema.TaggedError<BundleAlreadyPublished>()(
  "BundleAlreadyPublished",
  {},
) {}
/** A sent receipt has no decision or hand-off within the wait. */
export class OutcomesPending extends Schema.TaggedError<OutcomesPending>()("OutcomesPending", {}) {}
/** An open row's image has no right answer in the `sim` schema: it was not judged. */
export class RightAnswerMissing extends Schema.TaggedError<RightAnswerMissing>()("RightAnswerMissing", {}) {}
/** The published version is not in the settings export. */
export class VersionNotFound extends Schema.TaggedError<VersionNotFound>()("VersionNotFound", {}) {}
/** The promotion was still replaying when the wait ended. */
export class StillReplaying extends Schema.TaggedError<StillReplaying>()("StillReplaying", {}) {}

/** REQ-204, REQ-554: the gate's reasons, every one. The reasons are tags, never content. */
export class GateRefused extends Schema.TaggedError<GateRefused>()("GateRefused", {
  reasons: Schema.Array(Schema.Literals(["WrongAcceptance", "TooFewJudgedAcceptances", "PromotionRefused"])),
}) {}

/** The seed users this command signs in as (AD-17). */
export const OPERATOR = "mert.kaya";
export const PUBLISHER = "elif.sahin";
export const EMPLOYEES = ["ayse.demir", "can.yilmaz"] as const;
export const FINANCE = "zeynep.arslan";

/** At most this many examples in the weak version. */
export const MAX_EXAMPLES = 5;

const FLAGS = [
  "kind-count",
  "other-count",
  "kind-acceptable-percent",
  "sub-kind-percent",
  "wrong-acceptances",
  "seed",
  "prefix",
  "server",
  "wait-seconds",
] as const;
type Flag = (typeof FLAGS)[number];

/** The options after parsing and defaults. */
export interface SeedOptions {
  readonly shape: SeedShape;
  readonly seed: number;
  readonly prefix: string;
  readonly server: string | undefined;
  readonly waitSeconds: number;
}

const MAX_COUNT = 99_999;
const MAX_SEED = 4_294_967_295;
const MAX_WAIT_SECONDS = 86_400;

const integerIn = (text: string | undefined, fallback: number, max: number): number | undefined => {
  if (text === undefined) return fallback;
  if (!/^[0-9]+$/.test(text)) return undefined;
  const value = Number(text);
  return value <= max ? value : undefined;
};

/** Reads `--name value` and `--name=value`. Undefined for anything the command does not take or cannot compose. */
export const parseSeedArguments = (argv: ReadonlyArray<string>): SeedOptions | undefined => {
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
  const kindCount = integerIn(found["kind-count"], defaultShape.kindCount, MAX_COUNT);
  const otherCount = integerIn(found["other-count"], defaultShape.otherCount, MAX_COUNT);
  const kindAcceptablePercent = integerIn(found["kind-acceptable-percent"], defaultShape.kindAcceptablePercent, 100);
  const subKindPercent = integerIn(found["sub-kind-percent"], defaultShape.subKindPercent, 100);
  const wrongAcceptances = integerIn(found["wrong-acceptances"], defaultShape.wrongAcceptances, MAX_COUNT);
  const seed = integerIn(found.seed, 52, MAX_SEED);
  const waitSeconds = integerIn(found["wait-seconds"], 1800, MAX_WAIT_SECONDS);
  if (
    kindCount === undefined ||
    otherCount === undefined ||
    kindAcceptablePercent === undefined ||
    subKindPercent === undefined ||
    wrongAcceptances === undefined ||
    seed === undefined ||
    waitSeconds === undefined
  ) {
    return undefined;
  }
  const shape: SeedShape = { kindCount, otherCount, kindAcceptablePercent, subKindPercent, wrongAcceptances };
  const subKind = Math.max(Math.round((kindCount * subKindPercent) / 100), wrongAcceptances);
  if (subKind > kindCount) return undefined;
  return { shape, seed, prefix: found.prefix ?? "SEED", server: found.server, waitSeconds };
};

/** `seed judged acceptances <n> wrong <m>`. */
export const seedLine = (judged: number, wrong: number): string => `seed judged acceptances ${judged} wrong ${wrong}`;

const isConfigError = (error: unknown): error is ConfigError => error instanceof ConfigError;

/** A pool of its own over `DbConfig`, for the `sim` schema. `Layer.fresh`: the module layers are memoized. */
const simDatabase = Layer.fresh(
  SimRepository.layer.pipe(Layer.provide(Db.layer), Layer.provide(DbLive), Layer.provide(DbConfig.layer)),
);

/** A sent receipt with its job and the outcome the kernel issued. */
interface Sent {
  readonly receipt: SyntheticReceipt;
  readonly jobId: JobId;
  readonly outcome: string;
}

/** Sends `receipts` and waits; a refused job fails with its tag, a job with no outcome in time `OutcomesPending`. */
const sendAll = (employees: Employees, receipts: ReadonlyArray<SyntheticReceipt>, wait: Duration.Input) =>
  Effect.gen(function* () {
    const outcomes = yield* sendReceipts({ employees, receipts, wait });
    const sent: Array<Sent> = [];
    for (const [index, outcome] of outcomes.entries()) {
      if (outcome._tag === "Refused") return yield* Effect.fail({ _tag: outcome.refusal });
      if (outcome.outcome === "pending") return yield* new OutcomesPending();
      const receipt = receipts[index];
      if (receipt !== undefined) sent.push({ receipt, jobId: outcome.jobId, outcome: outcome.outcome });
    }
    return sent;
  });

/** Reads the evals export every 2 s until `versionId`'s promotion has left `replaying`; past `wait`, `StillReplaying`. */
const awaitGate = (operator: SimClient, versionId: BundleVersionId, wait: Duration.Input) =>
  Effect.gen(function* () {
    const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(wait);
    while (true) {
      const verdict = gateVerdictOf(yield* narrow(operator.recordExport.evals()), versionId);
      if (verdict._tag !== "StillReplaying") return verdict;
      if ((yield* Clock.currentTimeMillis) >= deadline) return yield* new StillReplaying();
      yield* Effect.sleep(Duration.seconds(2));
    }
  });

/** The seed command over `argv` (the arguments after the command name). Never touches `process`. */
export const runSeed = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const options = parseSeedArguments(argv);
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
    const base = options.server ?? `http://${configs.server.host}:${configs.server.port}`;
    const signIn = (name: string) => Effect.flatMap(passwordOf(name), (password) => signedIn(base, name, password));

    // REQ-555: refused right after the operator's sign-in, before anything is sent or written.
    const operator = yield* signIn(OPERATOR);
    if (operator.session.mode !== "simulation") return yield* new NotSimulation();
    if (operator.session.workingDay !== 0) return yield* new NotWorkingDayZero();
    const bundles = (yield* narrow(operator.client.recordExport.settingsLog())).bundles;
    const [live, ...others] = bundles;
    if (live === undefined || others.length > 0) return yield* new BundleAlreadyPublished();
    // INV-10, AD-10 point 2: the weak model is the live version's reference with the weak profile.
    const weakModel = yield* weakModelOf(live.model);

    const from = dateOfWorkingDay(operator.session.anchorDate, operator.session.workingDay);
    const history = yield* Effect.try({
      try: () => seedHistory(options.shape, options.seed, prefix, from),
      catch: () => new ArgumentsRefused(),
    });
    yield* Console.log(compositionLine(compositionOf(history.all)));

    const publisher = yield* signIn(PUBLISHER);
    const [first, second] = yield* Effect.forEach(EMPLOYEES, signIn);
    if (first === undefined || second === undefined) return yield* new ArgumentsRefused();
    const employees: Employees = [first.client, second.client];
    const finance = yield* signIn(FINANCE);
    const wait = Duration.seconds(options.waitSeconds);

    // REQ-546: the policy first, and only when it changed, so every job is received under it.
    yield* sendPolicyIfChanged(operator.client);
    // Every teacher-decided acceptance of the kind is drawn: the capacity holds every receipt sent. Raising it
    // tightens the check, so one operator's Propose applies at once; a capacity already as large is left as it is
    // (lowering it would loosen the check and wait for a second operator).
    const capacity = history.all.length + GOLDEN_SIZE;
    const current = (yield* narrow(operator.client.recordExport.settingsLog())).current.find(
      (setting) => setting.setting === "queueCapacity",
    )?.value;
    if (typeof current !== "number" || current < capacity) {
      yield* narrow(
        operator.client.inbox.operatorChange({
          payload: {
            _tag: "Propose",
            setting: "queueCapacity",
            value: capacity,
            why: "The seed raises the queue's capacity so that every teacher-decided acceptance of the drill's kind is judged.",
          },
        }),
      );
    }
    yield* nameKindsBeingEarned(operator.client, [DRILL_KIND]);

    const judged = yield* Effect.gen(function* () {
      const warmUp = yield* sendAll(employees, history.warmUp, wait);
      yield* loadGoldenSet({ operator: operator.client, employees, golden: { seed: options.seed, prefix, from } });
      const bulk = yield* sendAll(employees, history.bulk, wait);

      yield* narrow(
        operator.client.inbox.operatorChange({
          payload: { _tag: "AdvanceWorkingDay", why: "The seed closes its working day, so finance judges its queue." },
        }),
      );
      const queue = yield* awaitDrawnDay(finance.client, operator.session.workingDay, wait);
      const rows = yield* judgeQueue({ finance: finance.client, rows: queue.rows });
      const refused = rows.find((row) => row._tag === "Refused");
      if (refused !== undefined) return yield* Effect.fail({ _tag: refused.refusal });
      if (rows.some((row) => row._tag === "Unknown")) return yield* new RightAnswerMissing();
      const accepted = new Set<string>(rows.map((row) => row.jobId));
      // The warm-up's receipts first: their replay passes up anyway, so as examples they cost the gate nothing.
      return [...warmUp, ...bulk].filter((sent) => accepted.has(sent.jobId));
    }).pipe(Effect.provide(simDatabase));

    const examples = judged
      .filter(
        (sent) =>
          sent.receipt.row.kind === DRILL_KIND &&
          sent.receipt.row.subKind === MAIN_SUB_KIND &&
          sent.outcome === rightOutcomeOf(sent.receipt.row),
      )
      .slice(0, MAX_EXAMPLES)
      .map((sent) => ({ jobId: sent.jobId, answer: sent.outcome as "accept" | "reject" }));

    // As the second operator: the drill's signer (story 53) must not be the publisher (AD-11).
    yield* narrow(
      publisher.client.inbox.operatorChange({
        payload: {
          _tag: "PublishBundle",
          bundle: {
            model: weakModel,
            memoryVersionId: live.memoryVersionId,
            instructions,
            examples,
            values: bundleValues,
          },
          why: "The seed publishes a student version that accepts every receipt of a rare fuel sub-kind.",
        },
      }),
    );
    const published = (yield* narrow(operator.client.recordExport.settingsLog())).bundles.find(
      (bundle) => bundle.bundleVersionId !== live.bundleVersionId && bundle.model.modelId === weakModel.modelId,
    );
    if (published === undefined) return yield* new VersionNotFound();
    yield* narrow(
      publisher.client.inbox.operatorChange({
        payload: {
          _tag: "RequestPromotion",
          bundleVersionId: published.bundleVersionId,
          why: "The seed asks the gate whether the new student version may decide fuel alone.",
        },
      }),
    );

    // Story 108 (REQ-654 to REQ-657): finance reviews the teacher's precedent proposals, after the publication and the
    // request (INV-12) and before the gate is read, so a seed whose gate fails still fills memory.
    yield* Console.log(memoryLine(yield* reviewMemory({ finance: finance.client, wait })));

    const verdict = yield* awaitGate(operator.client, published.bundleVersionId, wait);
    if (verdict._tag === "Failed") return yield* new GateRefused({ reasons: verdict.reasons });
    if (verdict._tag === "Passed") yield* Console.log(seedLine(verdict.judged, 0));
  }).pipe(Effect.provide(FetchHttpClient.layer));

/** The failure's lines: one per gate reason, else its tag (or `Defect`), never its message. */
export const refusalLines = (cause: Cause.Cause<unknown>): ReadonlyArray<string> => {
  const squashed = Cause.squash(cause) as { readonly _tag?: unknown; readonly reasons?: unknown };
  if (squashed?._tag === "GateRefused" && Array.isArray(squashed.reasons)) {
    return squashed.reasons.map((reason) => `seed refused: ${String(reason)}`);
  }
  return [`seed refused: ${typeof squashed?._tag === "string" ? squashed._tag : "Defect"}`];
};

export default runSeed(commandArgs()).pipe(
  Effect.catchCause((cause) =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.interrupt
      : Effect.forEach(refusalLines(cause), (line) => Console.error(line)).pipe(
          Effect.andThen(
            Effect.sync(() => {
              process.exitCode = 1;
            }),
          ),
        ),
  ),
);
