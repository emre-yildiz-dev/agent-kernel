/**
 * `just cli bootstrap` (story 73; REQ-125, REQ-127, REQ-267, REQ-425, REQ-434, REQ-435, REQ-441, REQ-442, REQ-460,
 * REQ-483; AD-25 rule 5): creates the database when it is missing, migrates it, and hands the receipt pack, the model
 * references, the prices and the six seed users to the kernel's bootstrap, which fixes the mode for life. A second run
 * in the same mode changes nothing; the other mode is refused.
 *
 * Flags win over the environment:
 *
 * - `--mode live|simulation|sim` (else `MODE`), `--anchor-date YYYY-MM-DD` (else `ANCHOR_DATE`; simulation only).
 * - `--student|--teacher|--scoring <provider:model-id>`, `--<level>-input|--<level>-output <USD per 1M tokens>` and
 *   `--<level>-max-output <tokens>` (the model's own maximum output, REQ-515): all twelve, else the file
 *   `MODELS_FILE` names, else `ModelsRefused`. Model ids are never in code (INV-10).
 * - Passwords: `$CREDENTIALS_DIRECTORY/seed-passwords`, else `SEED_USER_PASSWORD` for everyone. The `.env.example`
 *   default is refused unless `ALLOW_DEFAULT_SEED_PASSWORD=true`, before any database work. No password is printed,
 *   logged or stored outside its argon2 hash, and the session secret is never read (REQ-460).
 *
 * `runBootstrap(argv)` returns the outcome or fails with a field-free tag; it never touches `process`. Only the
 * default export turns a failure into `bootstrap refused: <Tag>` on stderr and `process.exitCode = 1`.
 */

import { SeedLive } from "@kernel/auth/SeedLive";
import { UserSeeder } from "@kernel/auth/service/UserSeeder";
import { BootstrapConfig, type ModelEntry, microUsdPerMillionOf, modeOf } from "@kernel/config/BootstrapConfig";
import { DbConfig } from "@kernel/config/DbConfig";
import { PasswordHashConfig } from "@kernel/config/PasswordHashConfig";
import { DEFAULT_SEED_PASSWORD, SeedConfig } from "@kernel/config/SeedConfig";
import { Db } from "@kernel/db/Db";
import { DbLive } from "@kernel/db/DbLive";
import { migrateDatabase } from "@kernel/db/migrate";
import type { Mode } from "@kernel/domain/messages/out/exports/session";
import { PriceBasis } from "@kernel/domain/numbers";
import { type ModelReference, Provider, type Role } from "@kernel/domain/vocabulary";
import { dateOfWorkingDay, isCalendarDate, istanbulDate } from "@kernel/domain/workingDay";
import type { Price } from "@kernel/kernel/gateway/priceList";
import { packLayer } from "@kernel/kernel/pack";
import { type BootstrapInput, type BootstrapOutcome, bootstrapDatabase } from "@kernel/kernel/settings/bootstrap";
import { receiptPack } from "@kernel/receipts/pack";
import { Cause, Console, DateTime, Effect, Exit, Layer, Option, Redacted, Schema } from "effect";
import { ConfigError } from "effect/Config";
import { SqlClient } from "effect/sql/SqlClient";
import { isSqlError } from "effect/sql/SqlError";
import { commandArgs } from "../loadCommand.js";

// ---------------------------------------------------------------------------------------------------------------
// Refusals: field-free tags. The kernel's own (`ModeMismatch`, its settings and record tags) and `packages/auth`'s
// `PasswordRefused` pass through as they are.

/** An unknown, repeated or valueless flag, or no mode at all, or a mode that is none of live, simulation, sim. */
export class ArgumentsRefused extends Schema.TaggedError<ArgumentsRefused>()("ArgumentsRefused", {}) {}
/** A variable `packages/config` reads did not parse. */
export class ConfigurationRefused extends Schema.TaggedError<ConfigurationRefused>()("ConfigurationRefused", {}) {}
/** A seed user's password is the `.env.example` default and `ALLOW_DEFAULT_SEED_PASSWORD` is not true. */
export class DefaultSeedPasswordRefused extends Schema.TaggedError<DefaultSeedPasswordRefused>()(
  "DefaultSeedPasswordRefused",
  {},
) {}
/** The passwords file has no line for a seed user. */
export class SeedPasswordMissing extends Schema.TaggedError<SeedPasswordMissing>()("SeedPasswordMissing", {}) {}
/** The model flags are partial, or a reference or price is malformed, or the models file is missing or malformed. */
export class ModelsRefused extends Schema.TaggedError<ModelsRefused>()("ModelsRefused", {}) {}
/** An anchor date in live mode, or one that is not a YYYY-MM-DD calendar date. */
export class AnchorDateRefused extends Schema.TaggedError<AnchorDateRefused>()("AnchorDateRefused", {}) {}
/** The database name in `DATABASE_URL` is not `^[a-z_][a-z0-9_]*$`. */
export class DatabaseNameRefused extends Schema.TaggedError<DatabaseNameRefused>()("DatabaseNameRefused", {}) {}
/** A seed user's name is already taken in `auth.users` (an existing database with no mode). Nothing is kept. */
export class SeedUserExists extends Schema.TaggedError<SeedUserExists>()("SeedUserExists", {}) {}
/** PostgreSQL could not be reached, or creating or migrating the database failed. */
export class DatabaseUnavailable extends Schema.TaggedError<DatabaseUnavailable>()("DatabaseUnavailable", {}) {}

const isConfigError = (error: unknown): error is ConfigError => error instanceof ConfigError;

// ---------------------------------------------------------------------------------------------------------------
// Pure parts.

/** The six seed users, named as the screens name their people (AD-17, the host contract). */
export const SEED_USERS: ReadonlyArray<{ readonly name: string; readonly role: Role }> = [
  { name: "mert.kaya", role: "operator" },
  { name: "elif.sahin", role: "operator" },
  { name: "zeynep.arslan", role: "finance" },
  { name: "burak.celik", role: "finance" },
  { name: "ayse.demir", role: "employee" },
  { name: "can.yilmaz", role: "employee" },
];

const LEVELS = ["student", "teacher", "scoring"] as const;
type Level = (typeof LEVELS)[number];

const VALUE_FLAGS = [
  "mode",
  "anchor-date",
  ...LEVELS,
  ...LEVELS.flatMap((level) => [`${level}-input`, `${level}-output`, `${level}-max-output`]),
] as const;

/** The flags as given: name without `--` to value. */
export type Arguments = Readonly<Partial<Record<(typeof VALUE_FLAGS)[number], string>>>;

/**
 * Reads `--name value` and `--name=value`. Undefined for an unknown flag, a repeated one, one without a value, or a
 * bare word.
 */
export const parseArguments = (argv: ReadonlyArray<string>): Arguments | undefined => {
  const known = new Set<string>(VALUE_FLAGS);
  const found: Record<string, string> = {};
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
  }
  return found as Arguments;
};

const decodeProvider = Schema.decodeUnknownOption(Provider);

/** `<provider>:<model-id>`, split at the first `:`; the provider must be one of `Provider`. */
export const modelReferenceOf = (text: string): ModelReference | undefined => {
  const at = text.indexOf(":");
  if (at < 0) return undefined;
  const provider = decodeProvider(text.slice(0, at));
  const modelId = text.slice(at + 1);
  if (Option.isNone(provider) || modelId === "") return undefined;
  return { provider: provider.value, modelId };
};

/** A flag's maximum output as a number: a positive integer in decimal digits, else NaN (refused by `modelsOf`). */
const maxOutputOf = (text: string): number => (/^[1-9][0-9]*$/.test(text) ? Number(text) : Number.NaN);

/** The model entries from all twelve flags, from the file, or undefined when partial or absent. */
const entriesOf = (
  args: Arguments,
  file: ReadonlyArray<ModelEntry> | undefined,
): ReadonlyArray<ModelEntry> | undefined => {
  const given = LEVELS.flatMap((level) => [
    args[level],
    args[`${level}-input`],
    args[`${level}-output`],
    args[`${level}-max-output`],
  ]);
  if (given.every((value) => value === undefined)) return file;
  if (given.some((value) => value === undefined)) return undefined;
  return LEVELS.map((level) => ({
    reference: args[level] ?? "",
    inputPrice: args[`${level}-input`] ?? "",
    outputPrice: args[`${level}-output`] ?? "",
    maxOutputTokens: maxOutputOf(args[`${level}-max-output`] ?? ""),
  }));
};

const isPriceBasis = Schema.is(PriceBasis);

/**
 * The three references and the price list (one price per reference: two levels on one reference must name the same
 * prices, maximum and basis). Every price states its basis: the entry's, else `billed` (story 63, REQ-591). Undefined
 * for a malformed reference or price, a maximum output that is not a positive safe integer, or an unknown basis.
 */
export const modelsOf = (
  entries: ReadonlyArray<ModelEntry>,
):
  | { readonly references: Readonly<Record<Level, ModelReference>>; readonly prices: ReadonlyArray<Price> }
  | undefined => {
  const references: Partial<Record<Level, ModelReference>> = {};
  const prices: Array<Price> = [];
  for (const [i, level] of LEVELS.entries()) {
    const entry = entries[i];
    if (entry === undefined) return undefined;
    const reference = modelReferenceOf(entry.reference);
    const input = microUsdPerMillionOf(entry.inputPrice);
    const output = microUsdPerMillionOf(entry.outputPrice);
    const maxOutputTokens = entry.maxOutputTokens;
    if (reference === undefined || input === undefined || output === undefined) return undefined;
    if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1) return undefined;
    const basis = entry.basis ?? "billed";
    if (!isPriceBasis(basis)) return undefined;
    references[level] = reference;
    const price: Price = {
      ...reference,
      inputMicroUsdPerMillion: input,
      outputMicroUsdPerMillion: output,
      maxOutputTokens,
      basis,
    };
    const same = prices.find((p) => p.provider === price.provider && p.modelId === price.modelId);
    if (same === undefined) prices.push(price);
    else if (
      same.inputMicroUsdPerMillion !== input ||
      same.outputMicroUsdPerMillion !== output ||
      same.maxOutputTokens !== maxOutputTokens ||
      same.basis !== basis
    ) {
      return undefined;
    }
  }
  const { student, teacher, scoring } = references;
  if (student === undefined || teacher === undefined || scoring === undefined) return undefined;
  return { references: { student, teacher, scoring }, prices };
};

/**
 * The anchor date, the date of working day 1 (AD-15, REQ-483). Live: the bootstrap's own working date in Istanbul,
 * the next Monday on a weekend; a given date is refused. Simulation: the given date, else the same rule.
 */
export const anchorDateOf = (mode: Mode, given: string | undefined, now: Date): string | undefined => {
  if (given !== undefined) return mode === "simulation" && isCalendarDate(given) ? given : undefined;
  return dateOfWorkingDay(istanbulDate(now), 1);
};

const databaseNamePattern = /^[a-z_][a-z0-9_]*$/;

/** The database a connection URL names (URL or socket form), or undefined when it is not a safe name. */
export const databaseNameOf = (url: string): string | undefined => {
  try {
    const name = decodeURIComponent(new URL(url).pathname.replace(/^\//, ""));
    return databaseNamePattern.test(name) ? name : undefined;
  } catch {
    return undefined;
  }
};

/** The same URL with the database `postgres`: host, port, user and query parameters kept. */
export const maintenanceUrlOf = (url: string): string => {
  const parsed = new URL(url);
  parsed.pathname = "/postgres";
  return parsed.toString();
};

const sqlStatePattern = /^[0-9A-Z]{5}$/;

/** The PostgreSQL SQLSTATE an error carries, searching its `reason` and `cause` chain. */
const sqlStateOf = (error: unknown): string | undefined => {
  const seen = new Set<unknown>();
  let queue: Array<unknown> = [error];
  while (queue.length > 0) {
    const next: Array<unknown> = [];
    for (const value of queue) {
      if (typeof value !== "object" || value === null || seen.has(value)) continue;
      seen.add(value);
      if (Cause.isCause(value)) {
        next.push(Cause.squash(value));
        continue;
      }
      const record = value as { code?: unknown; reason?: unknown; cause?: unknown };
      if (typeof record.code === "string" && sqlStatePattern.test(record.code)) return record.code;
      next.push(record.reason, record.cause);
    }
    queue = next;
  }
  return undefined;
};

// ---------------------------------------------------------------------------------------------------------------
// The command.

/** A pool of its own over `url`. `Layer.fresh`: the module constants `DbLive` and `Db.layer` are memoized. */
const poolFor = (url: string, poolSize: number, statementTimeoutMillis: number) =>
  Layer.fresh(
    Db.layer.pipe(
      Layer.provideMerge(DbLive),
      Layer.provide(Layer.succeed(DbConfig, { url: Redacted.make(url), poolSize, statementTimeoutMillis })),
    ),
  );

/** `select 1` on the target; when PostgreSQL answers 3D000 (no such database), creates it from `postgres`. */
export const ensureDatabase = (url: string, statementTimeoutMillis: number) =>
  Effect.gen(function* () {
    const name = databaseNameOf(url);
    if (name === undefined) return yield* new DatabaseNameRefused();
    const selectOne = Effect.gen(function* () {
      const sql = yield* SqlClient;
      yield* sql.unsafe("SELECT 1");
    });
    const probe = yield* Effect.exit(selectOne.pipe(Effect.provide(poolFor(url, 1, statementTimeoutMillis))));
    if (Exit.isSuccess(probe)) return "exists" as const;
    if (sqlStateOf(Cause.squash(probe.cause)) !== "3D000") return yield* new DatabaseUnavailable();
    const create = Effect.gen(function* () {
      const sql = yield* SqlClient;
      yield* sql.unsafe(`CREATE DATABASE "${name}"`);
    }).pipe(Effect.provide(poolFor(maintenanceUrlOf(url), 1, statementTimeoutMillis)));
    const created = yield* Effect.exit(create);
    // 42P04: another bootstrap created it meanwhile.
    if (Exit.isFailure(created) && sqlStateOf(Cause.squash(created.cause)) !== "42P04") {
      return yield* new DatabaseUnavailable();
    }
    return "created" as const;
  });

/** Every bootstrap refusal and pass-through failure, for callers that match on `_tag`. */
export type BootstrapRefusal = Effect.Error<ReturnType<typeof runBootstrap>>;

/** The bootstrap command over `argv` (the arguments after the command name). */
export const runBootstrap = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    // (1) Configuration and refusals, before any database work.
    const configs = yield* Effect.all({
      seed: SeedConfig,
      boot: BootstrapConfig,
      db: DbConfig,
    }).pipe(
      Effect.provide(Layer.mergeAll(SeedConfig.layer, BootstrapConfig.layer, DbConfig.layer)),
      Effect.catchIf(isConfigError, () => Effect.fail(new ConfigurationRefused())),
    );
    const args = parseArguments(argv);
    if (args === undefined) return yield* new ArgumentsRefused();
    const modeText = args.mode ?? Option.getOrUndefined(configs.boot.mode);
    const mode = modeText === undefined ? undefined : modeOf(modeText);
    if (mode === undefined) return yield* new ArgumentsRefused();

    const fileEntries =
      configs.boot.models._tag === "Read"
        ? LEVELS.map((level) => (configs.boot.models as { models: Record<Level, ModelEntry> }).models[level])
        : undefined;
    const hasFlags = LEVELS.some(
      (level) =>
        args[level] !== undefined ||
        args[`${level}-input`] !== undefined ||
        args[`${level}-output`] !== undefined ||
        args[`${level}-max-output`] !== undefined,
    );
    if (!hasFlags && configs.boot.models._tag === "Refused") return yield* new ModelsRefused();
    const entries = entriesOf(args, fileEntries);
    const models = entries === undefined ? undefined : modelsOf(entries);
    if (models === undefined) return yield* new ModelsRefused();

    // (2) The anchor date, from Effect's clock.
    const now = DateTime.toDateUtc(yield* DateTime.now);
    const anchorDate = anchorDateOf(mode, args["anchor-date"] ?? Option.getOrUndefined(configs.boot.anchorDate), now);
    if (anchorDate === undefined) return yield* new AnchorDateRefused();

    const passwords = configs.seed.passwords;
    const users: Array<{ readonly name: string; readonly role: Role; readonly password: Redacted.Redacted<string> }> =
      [];
    for (const user of SEED_USERS) {
      const password = passwords._tag === "Shared" ? passwords.password : passwords.byName.get(user.name);
      if (password === undefined) return yield* new SeedPasswordMissing();
      if (Redacted.value(password) === DEFAULT_SEED_PASSWORD && !configs.seed.allowDefaultPassword) {
        return yield* new DefaultSeedPasswordRefused();
      }
      users.push({ ...user, password });
    }

    // (3) The database: created when missing, then migrated (idempotent).
    const url = Redacted.value(configs.db.url);
    yield* ensureDatabase(url, configs.db.statementTimeoutMillis);

    const input: BootstrapInput = {
      mode,
      anchorDate,
      ...models.references,
      prices: models.prices,
      users: SEED_USERS,
    };

    // (4) One pool for the migration, the kernel's bootstrap and the seeder, so the users join its transaction.
    const seedUsers = Effect.gen(function* () {
      const seeder = yield* UserSeeder;
      let inserted = 0;
      for (const user of users) {
        const principal = yield* seeder.seedUser({
          name: user.name,
          role: user.role,
          password: Redacted.value(user.password),
        });
        // A taken name would leave a `user` change that says bootstrap seeded what it did not (INV-13): refuse, and
        // the whole bootstrap rolls back.
        if (Option.isNone(principal)) return yield* new SeedUserExists();
        inserted += 1;
      }
      return inserted;
    });
    const target = poolFor(url, 2, configs.db.statementTimeoutMillis);
    const services = Layer.mergeAll(
      SeedLive.pipe(Layer.provide(PasswordHashConfig.layer)),
      packLayer(receiptPack),
    ).pipe(Layer.provideMerge(target));
    const outcome: BootstrapOutcome = yield* Effect.gen(function* () {
      yield* migrateDatabase.pipe(Effect.catchCause(() => Effect.fail(new DatabaseUnavailable())));
      return yield* bootstrapDatabase(input, seedUsers);
    }).pipe(
      Effect.provide(services),
      Effect.catchIf(isConfigError, () => Effect.fail(new ConfigurationRefused())),
      Effect.catchIf(isSqlError, () => Effect.fail(new DatabaseUnavailable())),
    );

    // (5) The mode and the counts; never a password.
    yield* Console.log(
      outcome._tag === "Seeded"
        ? `mode ${outcome.mode}: seeded ${outcome.settings} settings and ${outcome.users} users`
        : `mode ${outcome.mode}: already bootstrapped, nothing seeded`,
    );
    return outcome;
  });

/** The tag of a failure or defect, never its message. */
const tagOf = (cause: Cause.Cause<unknown>): string => {
  const squashed = Cause.squash(cause) as { readonly _tag?: unknown };
  return typeof squashed?._tag === "string" ? squashed._tag : "Defect";
};

export default runBootstrap(commandArgs()).pipe(
  Effect.catchCause((cause) =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.interrupt
      : Console.error(`bootstrap refused: ${tagOf(cause)}`).pipe(
          Effect.andThen(
            Effect.sync(() => {
              process.exitCode = 1;
            }),
          ),
        ),
  ),
);

/** Compile time: the command needs only the default services (`ConfigProvider`, `Clock`). */
export const runBootstrapNeedsNothing: Effect.Effect<BootstrapOutcome, unknown, never> = runBootstrap([]);
