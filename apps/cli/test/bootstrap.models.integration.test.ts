/**
 * The bootstrap's models file, end to end (story 27), against fresh databases:
 *
 * - REQ-143: a Bedrock model id with a colon (`bedrock:us.anthropic.claude-x-v1:0`) stays whole through `MODELS_FILE`,
 *   the bootstrap's split at the first colon (`modelReferenceOf`), the settings read, and the gateway's provider
 *   choice: the Bedrock stub's request path holds it whole.
 * - REQ-515: a models file that gives prices and each model's `maxOutputTokens`; price-list version one holds the
 *   given maximums, a new version by one operator changes one maximum, and a file without the field is refused.
 *
 * The gateway runs Bedrock's real provider over the in-process stub of `@kernel/test-utils/bedrockStub`, with
 * placeholder keys: no request leaves the process.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import type { Db } from "@kernel/db/Db";
import { UserId } from "@kernel/domain/ids";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Gateway, gatewayOf } from "@kernel/kernel/gateway/Gateway";
import { PriceLists } from "@kernel/kernel/gateway/priceList";
import { bedrockModels } from "@kernel/kernel/gateway/providers/bedrock";
import { packLayer } from "@kernel/kernel/pack";
import { Record } from "@kernel/kernel/record/Record";
import { OperatorChanges } from "@kernel/kernel/settings/OperatorChanges";
import { PriceListsLive } from "@kernel/kernel/settings/priceLists";
import { Settings } from "@kernel/kernel/settings/Settings";
import { receiptPack } from "@kernel/receipts/pack";
import { converseResponse, stubBedrock } from "@kernel/test-utils/bedrockStub";
import { dbLayerFor, type FreshDatabase, freshDatabase } from "@kernel/test-utils/freshDatabase";
import { Cause, ConfigProvider, Effect, Exit, Layer, Option, Redacted } from "effect";
import type { SqlClient } from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { runBootstrap } from "../src/commands/bootstrap.js";

const TIMEOUT = 120_000;

const base = { AUTH_ARGON2_MEMORY_COST: "8192", AUTH_ARGON2_TIME_COST: "1", ALLOW_DEFAULT_SEED_PASSWORD: "true" };

/** A Bedrock model id with a colon, as Bedrock names its versions. Model ids live in tests only (INV-10). */
const COLON_ID = "us.anthropic.claude-x-v1:0";

const dirs: Array<string> = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "bootstrap-models-"));
  dirs.push(dir);
  return dir;
};

/** Writes a models file of `models` and returns its path. */
const modelsFile = (models: unknown) => {
  const file = join(tempDir(), "models.json");
  writeFileSync(file, JSON.stringify(models));
  return file;
};

const run = (argv: ReadonlyArray<string>, env: { readonly [name: string]: string }) =>
  runBootstrap(argv).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { ...base, ...env } }))));

const tagOf = <A, E>(exit: Exit.Exit<A, E>): string => {
  if (Exit.isSuccess(exit)) return "ok";
  const squashed = Cause.squash(exit.cause) as { readonly _tag?: unknown };
  return typeof squashed._tag === "string" ? squashed._tag : "untagged";
};

const withFresh = <A, E, R>(label: string, use: (database: FreshDatabase) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.promise(() => freshDatabase(label)),
    use,
    (database) =>
      Effect.promise(() => database.drop()).pipe(
        Effect.andThen(
          Effect.sync(() => {
            for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
          }),
        ),
      ),
  );

/** The test-utils pool over `url`, typed here: `apps/cli` does not depend on `drizzle-orm` (as the other file). */
const dbOn = (url: string) => dbLayerFor(url) as unknown as Layer.Layer<Db | SqlClient, SqlError>;

/** The kernel's services of the database at `url` with the receipt pack, as the worker composes them. */
const kernelOn = (url: string) => {
  const deps = Layer.mergeAll(Calendar.layer, packLayer(receiptPack));
  return Layer.mergeAll(
    Record.layer,
    Settings.layer,
    PriceListsLive,
    OperatorChanges.layer.pipe(Layer.provide(Record.layer.pipe(Layer.provide(deps)))),
  ).pipe(Layer.provideMerge(deps), Layer.provideMerge(dbOn(url)));
};

const onDatabase = <A, E>(url: string, effect: Effect.Effect<A, E, Layer.Success<ReturnType<typeof kernelOn>>>) =>
  Effect.promise(() => Effect.runPromise(effect.pipe(Effect.provide(kernelOn(url)))));

const entry = (reference: string, maxOutputTokens: number) => ({
  reference,
  inputPrice: "3",
  outputPrice: "15",
  maxOutputTokens,
});

const sim = ["--mode", "simulation", "--anchor-date", "2026-11-26"];

describe("the bootstrap's models file", () => {
  it.live(
    "REQ-143: a Bedrock model id with a colon stays whole from MODELS_FILE to the request path",
    () =>
      withFresh("s27_colon", (database) =>
        Effect.gen(function* () {
          const file = modelsFile({
            student: entry("scripted:s27-student", 4_096),
            teacher: entry(`bedrock:${COLON_ID}`, 8_192),
            scoring: entry("scripted:s27-scoring", 1_024),
          });
          yield* run(sim, { DATABASE_URL: database.url, MODELS_FILE: file });

          const stub = stubBedrock(() => converseResponse([{ text: "{}" }], { inputTokens: 10, outputTokens: 2 }));
          const gateway = gatewayOf<typeof receiptPack>();
          const { teacher, ending } = yield* onDatabase(
            database.url,
            Effect.gen(function* () {
              const models = yield* Settings.use((settings) => settings.models);
              const record = yield* Record;
              const imageId = yield* record.storeImage(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]), "image/png");
              const jobId = Bun.randomUUIDv7() as never;
              const result = yield* Effect.flatMap(gateway, (g) =>
                g.run({
                  identity: "extraction",
                  input: { imageId, budgetLimit: 50_000 },
                  images: [imageId],
                  level: "teacher",
                  purpose: "live",
                  subject: { _tag: "Job", jobId },
                  step: "extract/teacher",
                }),
              ).pipe(
                Effect.provide(
                  Gateway.layer({
                    mode: "simulation",
                    providers: {
                      bedrock: bedrockModels({
                        config: {
                          region: "us-east-1",
                          credentialsMode: "explicit",
                          accessKeyId: Option.some(Redacted.make("stub-access-key")),
                          secretAccessKey: Option.some(Redacted.make("stub-secret")),
                          sessionToken: Option.none(),
                          apiKey: Option.none(),
                        },
                        http: stub.layer,
                      }),
                    },
                  }),
                ),
              );
              return { teacher: models.teacher, ending: result.ending._tag };
            }),
          );
          // The settings read: the id after the first colon, whole.
          assert.deepStrictEqual(teacher, { provider: "bedrock", modelId: COLON_ID });
          // The gateway chose the Bedrock provider and handed it the whole id: the request reached the stub.
          assert.strictEqual(ending, "MalformedOutput");
          assert.strictEqual(stub.requests.length, 1);
          const path = new URL(stub.requests[0]?.url ?? "http://x/").pathname;
          assert.strictEqual(path, `/model/${encodeURIComponent(COLON_ID)}/converse`);
          assert.strictEqual(decodeURIComponent(path.split("/")[2] ?? ""), COLON_ID);
        }),
      ),
    TIMEOUT,
  );

  it.live(
    "REQ-515: version one holds the file's maximums; one operator's new version changes one; no field is refused",
    () =>
      withFresh("s27_max", (database) =>
        Effect.gen(function* () {
          const file = modelsFile({
            student: entry("scripted:s27-student", 4_096),
            teacher: entry("scripted:s27-teacher", 8_192),
            scoring: entry("scripted:s27-scoring", 1_024),
          });
          yield* run(sim, { DATABASE_URL: database.url, MODELS_FILE: file });

          const { first, second } = yield* onDatabase(
            database.url,
            Effect.gen(function* () {
              const prices = yield* PriceLists;
              const first = yield* prices.current;
              const store = yield* OperatorChanges;
              const changed = first.prices.map((price) =>
                price.modelId === "s27-teacher" ? { ...price, maxOutputTokens: 16_384 } : price,
              );
              const operator = UserId.make(Bun.randomUUIDv7());
              const { changeId } = yield* store.propose({
                setting: "priceList",
                value: changed,
                who: operator,
                why: "the teacher's maximum output",
              });
              // One operator: no confirmation by a second person.
              yield* store.apply(changeId);
              return { first, second: yield* prices.current };
            }),
          );
          assert.deepStrictEqual(
            first.prices.map((price) => [price.modelId, price.maxOutputTokens]),
            [
              ["s27-student", 4_096],
              ["s27-teacher", 8_192],
              ["s27-scoring", 1_024],
            ],
          );
          assert.notStrictEqual(second.priceListVersionId, first.priceListVersionId);
          assert.deepStrictEqual(
            second.prices.map((price) => [price.modelId, price.maxOutputTokens]),
            [
              ["s27-student", 4_096],
              ["s27-teacher", 16_384],
              ["s27-scoring", 1_024],
            ],
          );
        }),
      ).pipe(
        Effect.andThen(
          withFresh("s27_nomax", (database) =>
            Effect.gen(function* () {
              const { maxOutputTokens: _, ...without } = entry("scripted:s27-student", 4_096);
              const file = modelsFile({ student: without, teacher: without, scoring: without });
              const exit = yield* Effect.exit(run(sim, { DATABASE_URL: database.url, MODELS_FILE: file }));
              assert.strictEqual(tagOf(exit), "ModelsRefused");
            }),
          ),
        ),
      ),
    TIMEOUT,
  );
});
