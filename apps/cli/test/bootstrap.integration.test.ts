/**
 * The bootstrap command through `runBootstrap` with the receipt pack and a `ConfigProvider` map (story 73): REQ-125,
 * REQ-127, REQ-267, REQ-270, REQ-425, REQ-434, REQ-435, REQ-441, REQ-442, REQ-460, REQ-483. Assertions read the
 * returned outcome or the failure, never `process.exitCode`.
 *
 * `AUTH_SECRET` is never in the bootstrap's map (REQ-460); sign-in afterwards goes through `AuthLive` with a secret.
 * The argon2 costs are low so the tests hash quickly.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { AuthLive } from "@kernel/auth/AuthLive";
import { AuthService } from "@kernel/auth/AuthService";
import { AuthConfig } from "@kernel/config/AuthConfig";
import type { Db } from "@kernel/db/Db";
import { dateOfWorkingDay } from "@kernel/domain/workingDay";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { packLayer } from "@kernel/kernel/pack";
import { Settings } from "@kernel/kernel/settings/Settings";
import { SettingValues } from "@kernel/kernel/settings/SettingValues";
import { receiptPack } from "@kernel/receipts/pack";
import {
  dbLayerFor,
  execOn,
  type FreshDatabase,
  freshDatabase,
  randomHex,
  runOn,
  sharedServerUrl,
} from "@kernel/test-utils/freshDatabase";
import { Cause, ConfigProvider, Effect, Exit, Layer, Redacted } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { TestClock } from "effect/testing";
import { ensureDatabase, runBootstrap, SEED_USERS } from "../src/commands/bootstrap.js";

const TIMEOUT = 120_000;

/** Settings seeded per name: every setting value, then mode, anchor, three models, policy, price list and bundle. */
const SEEDED_SETTINGS = Object.keys(SettingValues.fields).length + 8;

const base = { AUTH_ARGON2_MEMORY_COST: "8192", AUTH_ARGON2_TIME_COST: "1" } as const;

/** Twelve model flags with scripted references named after `label`. */
const modelFlags = (label: string) => [
  "--student",
  `scripted:${label}-student`,
  "--student-input",
  "0.25",
  "--student-max-output",
  "4096",
  "--student-output",
  "1.25",
  "--teacher",
  `scripted:${label}-teacher`,
  "--teacher-input",
  "3",
  "--teacher-max-output",
  "8192",
  "--teacher-output",
  "15",
  "--scoring",
  `scripted:${label}-scoring`,
  "--scoring-input",
  "0.000001",
  "--scoring-max-output",
  "1024",
  "--scoring-output",
  "0.5",
];

/** The same twelve values as `modelFlags(label)`, as a models file. */
const modelsFileOf = (dir: string, label: string) => {
  const file = join(dir, "models.json");
  writeFileSync(
    file,
    JSON.stringify({
      student: {
        reference: `scripted:${label}-student`,
        inputPrice: "0.25",
        outputPrice: "1.25",
        maxOutputTokens: 4096,
      },
      teacher: { reference: `scripted:${label}-teacher`, inputPrice: "3", outputPrice: "15", maxOutputTokens: 8192 },
      scoring: {
        reference: `scripted:${label}-scoring`,
        inputPrice: "0.000001",
        outputPrice: "0.5",
        maxOutputTokens: 1024,
      },
    }),
  );
  return file;
};

const run = (argv: ReadonlyArray<string>, env: Record<string, string>) =>
  runBootstrap(argv).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { ...base, ...env } }))));

/** The tag a failed run ends with. */
const tagOf = <A, E>(exit: Exit.Exit<A, E>): string => {
  if (Exit.isSuccess(exit)) return "ok";
  const squashed = Cause.squash(exit.cause) as { readonly _tag?: unknown };
  return typeof squashed._tag === "string" ? squashed._tag : "untagged";
};

/** A fresh (created, migrated, empty) database for the test, dropped afterwards. */
const withFresh = <A, E, R>(label: string, use: (database: FreshDatabase) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.promise(() => freshDatabase(label)),
    use,
    (database) => Effect.promise(() => database.drop()),
  );

const dirs: Array<string> = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "bootstrap-cli-"));
  dirs.push(dir);
  return dir;
};
const cleanDirs = Effect.sync(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * The test-utils pool over `url`, typed here: `apps/cli` does not depend on `drizzle-orm`, so the Drizzle handle's
 * type does not resolve from this package and would widen the layer's requirements to `any`.
 */
const dbOn = (url: string) => dbLayerFor(url) as unknown as Layer.Layer<Db | SqlClient, SqlError>;

/** Rows of one query against the database at `url`, on a short-lived pool. */
const query = <T extends object>(url: string, text: string) =>
  Effect.promise(() =>
    runOn(
      url,
      Effect.gen(function* () {
        const client = yield* SqlClient;
        return yield* client.unsafe<T>(text);
      }),
    ),
  );

/** Row counts of the change log, the record and the users. */
const countsOn = (url: string) =>
  Effect.map(
    query<{ changes: number; events: number; users: number }>(
      url,
      `SELECT (SELECT count(*)::int FROM settings.operator_changes) AS changes,
              (SELECT count(*)::int FROM record.events) AS events,
              (SELECT count(*)::int FROM auth.users) AS users`,
    ),
    (rows) => ({ ...rows[0] }),
  );

/** `name` and `role`, sorted by role then name. */
const usersOn = (url: string) =>
  Effect.map(
    query<{ name: string; role: string }>(url, "SELECT name, role FROM auth.users ORDER BY role, name"),
    (rows) => rows.map((row) => ({ ...row })),
  );

/** Settings and the Calendar of the database at `url`, with the receipt pack. */
const readOn = <A, E>(url: string, effect: Effect.Effect<A, E, Settings | Calendar>) =>
  Effect.promise(() =>
    Effect.runPromise(
      effect.pipe(
        Effect.provide(
          Layer.mergeAll(Settings.layer.pipe(Layer.provide(packLayer(receiptPack))), Calendar.layer).pipe(
            Layer.provide(dbOn(url)),
          ),
        ),
      ),
    ),
  );

const priceListsOn = (url: string) =>
  Effect.map(query<{ content: unknown }>(url, "SELECT content FROM settings.price_lists"), (rows) =>
    rows.map((row) => row.content),
  );

const authConfig = Layer.succeed(AuthConfig, {
  secret: Redacted.make("s".repeat(32)),
  sessionIdleSeconds: 604800,
  sessionAbsoluteSeconds: 2592000,
  sessionUpdateAgeSeconds: 86400,
  sessionFreshAgeSeconds: 900,
  argon2MemoryCost: 8192,
  argon2TimeCost: 1,
  argon2Parallelism: 1,
  hashConcurrency: 4,
  cookieSecure: false,
});

/** Whether `name` signs in with `password` through `AuthLive`, with a session secret, on the real clock. */
const signsIn = (url: string, name: string, password: string) =>
  Effect.promise(() =>
    Effect.runPromise(
      Effect.exit(AuthService.use((auth) => auth.signIn({ name, password }))).pipe(
        Effect.map(Exit.isSuccess),
        Effect.provide(AuthLive.pipe(Layer.provide(Layer.mergeAll(dbOn(url), authConfig)))),
      ),
    ),
  );

const databaseExists = (name: string) =>
  Effect.map(
    query<{ n: number }>(sharedServerUrl(), `SELECT count(*)::int AS n FROM pg_database WHERE datname = '${name}'`),
    (rows) => (rows[0]?.n ?? 0) > 0,
  );

/** A database name nobody created yet, its URL, and a finalizer that drops it. */
const missingDatabase = (label: string) => {
  const name = `${label}_${randomHex()}`;
  const url = new URL(sharedServerUrl());
  url.pathname = `/${name}`;
  return {
    name,
    url: url.toString(),
    drop: Effect.promise(() => execOn(sharedServerUrl(), `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)),
  };
};

describe("bootstrap command", () => {
  it.live(
    "REQ-125, REQ-127, REQ-435, REQ-460: creates a missing database, seeds it once, then refuses live",
    () => {
      const missing = missingDatabase("s73_cli_new");
      return Effect.gen(function* () {
        assert.isFalse(yield* databaseExists(missing.name));
        const env = { DATABASE_URL: missing.url, ALLOW_DEFAULT_SEED_PASSWORD: "true" };
        const sim = ["--mode", "simulation", "--anchor-date", "2026-11-26"];

        const first = yield* run([...sim, ...modelFlags("a")], env);
        assert.deepStrictEqual(first, { _tag: "Seeded", mode: "simulation", settings: SEEDED_SETTINGS, users: 6 });
        assert.isTrue(yield* databaseExists(missing.name));

        assert.deepStrictEqual(yield* usersOn(missing.url), [
          { name: "ayse.demir", role: "employee" },
          { name: "can.yilmaz", role: "employee" },
          { name: "burak.celik", role: "finance" },
          { name: "zeynep.arslan", role: "finance" },
          { name: "elif.sahin", role: "operator" },
          { name: "mert.kaya", role: "operator" },
        ]);
        // REQ-460: seeded with no AUTH_SECRET; the passwords verify at sign-in through AuthLive with one.
        assert.isTrue(yield* signsIn(missing.url, "mert.kaya", "kernel-seed-password"));
        assert.isFalse(yield* signsIn(missing.url, "mert.kaya", "another-password-1"));

        // REQ-435: again in the same mode with other references: nothing changes.
        const before = yield* countsOn(missing.url);
        const models = yield* readOn(
          missing.url,
          Settings.use((s) => s.models),
        );
        const second = yield* run([...sim, ...modelFlags("b")], env);
        assert.deepStrictEqual(second, { _tag: "Unchanged", mode: "simulation" });
        assert.deepStrictEqual(yield* countsOn(missing.url), before);
        assert.deepStrictEqual(
          yield* readOn(
            missing.url,
            Settings.use((s) => s.models),
          ),
          models,
        );

        // REQ-125: the other mode is refused and writes nothing.
        const live = yield* Effect.exit(run(["--mode", "live", ...modelFlags("a")], env));
        assert.strictEqual(tagOf(live), "ModeMismatch");
        assert.deepStrictEqual(yield* countsOn(missing.url), before);
      }).pipe(Effect.ensuring(missing.drop));
    },
    TIMEOUT,
  );

  it.live(
    "REQ-425: the default password is refused before any database work unless ALLOW_DEFAULT_SEED_PASSWORD=true",
    () => {
      const missing = missingDatabase("s73_cli_refused");
      return Effect.gen(function* () {
        for (const allow of [{}, { ALLOW_DEFAULT_SEED_PASSWORD: "" }, { ALLOW_DEFAULT_SEED_PASSWORD: "false" }]) {
          const exit = yield* Effect.exit(
            run(["--mode", "sim", ...modelFlags("a")], { DATABASE_URL: missing.url, ...allow }),
          );
          assert.strictEqual(tagOf(exit), "DefaultSeedPasswordRefused");
        }
        // The same default from a passwords file is refused too.
        const dir = tempDir();
        writeFileSync(
          join(dir, "seed-passwords"),
          SEED_USERS.map((user) => `${user.name}=kernel-seed-password`).join("\n"),
        );
        const fromFile = yield* Effect.exit(
          run(["--mode", "sim", ...modelFlags("a")], { DATABASE_URL: missing.url, CREDENTIALS_DIRECTORY: dir }),
        );
        assert.strictEqual(tagOf(fromFile), "DefaultSeedPasswordRefused");
        assert.isFalse(yield* databaseExists(missing.name));
      }).pipe(Effect.ensuring(Effect.andThen(missing.drop, cleanDirs)));
    },
    TIMEOUT,
  );

  it.live(
    "REQ-434, REQ-442: an existing empty database; each user signs in with their own password and no other's",
    () =>
      withFresh("s73_cli_file", (database) =>
        Effect.gen(function* () {
          const dir = tempDir();
          const passwords = Object.fromEntries(SEED_USERS.map((user, i) => [user.name, `pw-${i}-${randomHex()}=x`]));
          writeFileSync(
            join(dir, "seed-passwords"),
            `${Object.entries(passwords)
              .map(([name, password]) => `${name}=${password}`)
              .join("\r\n")}\r\n\r\n`,
          );
          const outcome = yield* run(["--mode", "simulation", ...modelFlags("f")], {
            DATABASE_URL: database.url,
            CREDENTIALS_DIRECTORY: dir,
          });
          assert.deepStrictEqual(outcome, { _tag: "Seeded", mode: "simulation", settings: SEEDED_SETTINGS, users: 6 });
          const counts = yield* countsOn(database.url);
          // One change per seeded setting and per user, each proposed and applied: two events.
          const changes = SEEDED_SETTINGS + 6;
          // Two per change, and the bootstrap's `BundleVersionPublished` (story 48).
          assert.deepStrictEqual(counts, { changes, events: 2 * changes + 1, users: 6 });
          const names = SEED_USERS.map((user) => user.name);
          for (const [i, name] of names.entries()) {
            assert.isTrue(yield* signsIn(database.url, name, passwords[name] ?? ""));
            const other = names[(i + 1) % names.length] ?? "";
            assert.isFalse(yield* signsIn(database.url, name, passwords[other] ?? ""));
          }
          // No password reached the change log or the record.
          const [leaks] = yield* query<{ n: number }>(
            database.url,
            "SELECT count(*)::int AS n FROM record.events WHERE payload::text LIKE '%pw-%'",
          );
          assert.strictEqual(leaks?.n, 0);
        }),
      ).pipe(Effect.ensuring(cleanDirs)),
    TIMEOUT,
  );

  it.live(
    "REQ-442: a missing user line is refused; a user's password the policy refuses rolls everything back",
    () =>
      withFresh("s73_cli_short", (database) =>
        Effect.gen(function* () {
          const dir = tempDir();
          const lines = SEED_USERS.slice(0, 5).map((user) => `${user.name}=long-enough-password-${user.name}`);
          writeFileSync(join(dir, "seed-passwords"), lines.join("\n"));
          const env = { DATABASE_URL: database.url, CREDENTIALS_DIRECTORY: dir };
          const missingLine = yield* Effect.exit(run(["--mode", "sim", ...modelFlags("m")], env));
          assert.strictEqual(tagOf(missingLine), "SeedPasswordMissing");

          // The sixth user's password is too short: the seeder fails after five inserts, in the bootstrap's
          // transaction, so nothing remains (one pool for the bootstrap and the seeder).
          writeFileSync(join(dir, "seed-passwords"), [...lines, "can.yilmaz=short"].join("\n"));
          const short = yield* Effect.exit(run(["--mode", "sim", ...modelFlags("m")], env));
          assert.strictEqual(tagOf(short), "PasswordRefused");
          assert.deepStrictEqual(yield* countsOn(database.url), { changes: 0, events: 0, users: 0 });
        }),
      ).pipe(Effect.ensuring(cleanDirs)),
    TIMEOUT,
  );

  it.live(
    "REQ-434: a seed name already taken on a mode-less database is SeedUserExists and nothing remains",
    () =>
      withFresh("s73_cli_taken", (database) =>
        Effect.gen(function* () {
          yield* query(
            database.url,
            `INSERT INTO auth.users (id, name, role, password_hash) VALUES ('${Bun.randomUUIDv7()}', 'can.yilmaz', 'operator', 'x')`,
          );
          const exit = yield* Effect.exit(
            run(["--mode", "sim", ...modelFlags("t")], {
              DATABASE_URL: database.url,
              ALLOW_DEFAULT_SEED_PASSWORD: "true",
            }),
          );
          assert.strictEqual(tagOf(exit), "SeedUserExists");
          assert.deepStrictEqual(yield* countsOn(database.url), { changes: 0, events: 0, users: 1 });
        }),
      ),
    TIMEOUT,
  );

  it.live(
    "REQ-441, REQ-483, REQ-484: arguments and MODELS_FILE give the same settings; prices in integer micro-USD",
    () =>
      withFresh("s73_cli_args", (byArgs) =>
        withFresh("s73_cli_file", (byFile) =>
          Effect.gen(function* () {
            const env = { ALLOW_DEFAULT_SEED_PASSWORD: "true" };
            yield* run(["--mode", "simulation", "--anchor-date", "2026-11-26", ...modelFlags("same")], {
              ...env,
              DATABASE_URL: byArgs.url,
            });
            yield* run([], {
              ...env,
              DATABASE_URL: byFile.url,
              MODE: "sim",
              ANCHOR_DATE: "2026-11-26",
              MODELS_FILE: modelsFileOf(tempDir(), "same"),
            });
            const read = Settings.use((s) =>
              Effect.all({ models: s.models, student: Effect.map(s.liveBundle, (b) => b.bundle.model) }),
            );
            const fromArgs = yield* readOn(byArgs.url, read);
            assert.deepStrictEqual(fromArgs, yield* readOn(byFile.url, read));
            assert.deepStrictEqual(fromArgs.student, { provider: "scripted", modelId: "same-student" });
            // REQ-267 on the simulation side: the pack's default bundle content and the given references.
            const simState = yield* readOn(
              byArgs.url,
              Settings.use((st) =>
                Effect.all({ bundle: Effect.map(st.liveBundle, (b) => b.bundle), models: st.models }),
              ),
            );
            assert.deepStrictEqual(simState.bundle.instructions, receiptPack.defaults.instructions);
            assert.deepStrictEqual(simState.bundle.values, receiptPack.defaults.bundleValues);
            assert.deepStrictEqual(simState.models, {
              teacher: { provider: "scripted", modelId: "same-teacher" },
              scoring: { provider: "scripted", modelId: "same-scoring" },
              analyst: { provider: "scripted", modelId: "same-teacher" },
            });
            const lists = yield* priceListsOn(byArgs.url);
            assert.deepStrictEqual(lists, yield* priceListsOn(byFile.url));
            assert.deepStrictEqual(lists, [
              [
                {
                  provider: "scripted",
                  modelId: "same-student",
                  inputMicroUsdPerMillion: 250_000,
                  outputMicroUsdPerMillion: 1_250_000,
                  maxOutputTokens: 4_096,
                  basis: "billed",
                },
                {
                  provider: "scripted",
                  modelId: "same-teacher",
                  inputMicroUsdPerMillion: 3_000_000,
                  outputMicroUsdPerMillion: 15_000_000,
                  maxOutputTokens: 8_192,
                  basis: "billed",
                },
                {
                  provider: "scripted",
                  modelId: "same-scoring",
                  inputMicroUsdPerMillion: 1,
                  outputMicroUsdPerMillion: 500_000,
                  maxOutputTokens: 1_024,
                  basis: "billed",
                },
              ],
            ]);
            // REQ-483, REQ-484: the given simulation anchor, served by the Calendar; day 6 is Thursday 3 December.
            const mode = yield* readOn(
              byFile.url,
              Calendar.use((c) => c.databaseMode),
            );
            assert.deepStrictEqual(mode, { mode: "simulation", anchorDate: "2026-11-26" });
            assert.strictEqual(dateOfWorkingDay(mode.anchorDate, 6), "2026-12-03");
          }),
        ),
      ).pipe(Effect.ensuring(cleanDirs)),
    TIMEOUT,
  );

  it.live(
    "REQ-441: partial flags, a malformed price and a malformed models file are ModelsRefused",
    () =>
      Effect.gen(function* () {
        const missing = missingDatabase("s73_cli_models");
        const env = { DATABASE_URL: missing.url, ALLOW_DEFAULT_SEED_PASSWORD: "true" };
        const partial = yield* Effect.exit(run(["--mode", "sim", ...modelFlags("x").slice(0, 6)], env));
        assert.strictEqual(tagOf(partial), "ModelsRefused");
        const badPrice = modelFlags("x").map((value) => (value === "0.25" ? "0.2500001" : value));
        assert.strictEqual(tagOf(yield* Effect.exit(run(["--mode", "sim", ...badPrice], env))), "ModelsRefused");
        const file = join(tempDir(), "models.json");
        writeFileSync(file, "{ not json");
        assert.strictEqual(
          tagOf(yield* Effect.exit(run(["--mode", "sim"], { ...env, MODELS_FILE: file }))),
          "ModelsRefused",
        );
        assert.strictEqual(tagOf(yield* Effect.exit(run(["--mode", "sim"], env))), "ModelsRefused");
        // Anchor refusals, before any database work too.
        assert.strictEqual(
          tagOf(yield* Effect.exit(run(["--mode", "live", "--anchor-date", "2026-11-30", ...modelFlags("x")], env))),
          "AnchorDateRefused",
        );
        assert.strictEqual(
          tagOf(yield* Effect.exit(run(["--mode", "sim", "--anchor-date", "2026-13-01", ...modelFlags("x")], env))),
          "AnchorDateRefused",
        );
        assert.strictEqual(
          tagOf(yield* Effect.exit(run(["--mode", "nope", ...modelFlags("x")], env))),
          "ArgumentsRefused",
        );
        const upper = new URL(missing.url);
        upper.pathname = "/S73_Upper";
        assert.strictEqual(
          tagOf(
            yield* Effect.exit(run(["--mode", "sim", ...modelFlags("x")], { ...env, DATABASE_URL: upper.toString() })),
          ),
          "DatabaseNameRefused",
        );
        assert.isFalse(yield* databaseExists(missing.name));
        // REQ-434: the "exists" branch for a fresh database, "created" for a missing name.
        const exists = yield* withFresh("s73_cli_exists", (fresh) => ensureDatabase(fresh.url, 10_000));
        assert.strictEqual(exists, "exists");
        assert.strictEqual(yield* ensureDatabase(missing.url, 10_000).pipe(Effect.ensuring(missing.drop)), "created");
      }).pipe(Effect.ensuring(cleanDirs)),
    TIMEOUT,
  );

  it.effect(
    "REQ-267, REQ-270, REQ-483: live on Saturday 2026-11-28 anchors on Monday; the pack's bundle and fixture policy",
    () =>
      withFresh("s73_cli_live", (database) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-11-28T10:00:00Z"));
          const outcome = yield* run(["--mode", "live", ...modelFlags("live")], {
            DATABASE_URL: database.url,
            ALLOW_DEFAULT_SEED_PASSWORD: "true",
          });
          assert.strictEqual(outcome._tag, "Seeded");
          const read = Effect.gen(function* () {
            const settings = yield* Settings;
            const calendar = yield* Calendar;
            return {
              bundle: (yield* settings.liveBundle).bundle,
              models: yield* settings.models,
              policy: (yield* settings.policy).policy,
              mode: yield* calendar.databaseMode,
            };
          });
          const state = yield* readOn(database.url, read);
          assert.deepStrictEqual(state.mode, { mode: "live", anchorDate: "2026-11-30" });
          assert.deepStrictEqual(state.bundle.model, { provider: "scripted", modelId: "live-student" });
          assert.deepStrictEqual(state.bundle.instructions, receiptPack.defaults.instructions);
          assert.deepStrictEqual(state.bundle.values, {
            amountLimit: { minorUnits: 500_000, currency: "TRY" },
            fieldCheckThreshold: 0.9,
          });
          assert.deepStrictEqual(state.models, {
            teacher: { provider: "scripted", modelId: "live-teacher" },
            scoring: { provider: "scripted", modelId: "live-scoring" },
            analyst: { provider: "scripted", modelId: "live-teacher" },
          });
          assert.deepStrictEqual(state.policy, receiptPack.defaults.policy);
          // REQ-270: the fixture policy's change is the bootstrap's.
          const proposers = yield* query<{ proposer: string }>(
            database.url,
            "SELECT proposer FROM settings.operator_changes WHERE setting = 'policy'",
          );
          assert.deepStrictEqual(
            proposers.map((row) => row.proposer),
            ["bootstrap"],
          );
        }),
      ),
    TIMEOUT,
  );
});
