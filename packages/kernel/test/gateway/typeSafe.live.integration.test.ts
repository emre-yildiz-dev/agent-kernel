/**
 * Live calls of the TypeSafe-protocol route (story 28, REQ-279). Each test skips without its own key and the models
 * file, so CI and every run without keys report them as skipped. Every value is read through `@kernel/config`: the key
 * and the URL from the environment, the scoring model's reference and prices from `MODELS_FILE`.
 *
 * They print only tags, HTTP status codes and numbers: no header, no response text, no key.
 *
 * - (a) `Gateway.score` in live mode through TypeSafe's own API, on a synthetic 512 × 512 PNG.
 * - (b) A probe of OpenCode Go's endpoint with the TypeSafe protocol: `typeSafeDecisions` pointed at
 *   `OpenCodeGoConfig.baseUrl`, called directly. It records which route works; it asserts nothing about the answer.
 */
import { assert, layer } from "@effect/vitest";
import { BootstrapConfig, type ModelsFile, microUsdPerMillionOf } from "@kernel/config/BootstrapConfig";
import { OpenCodeGoConfig } from "@kernel/config/OpenCodeGoConfig";
import { TypeSafeConfig } from "@kernel/config/TypeSafeConfig";
import { JobId, PriceListVersionId } from "@kernel/domain/ids";
import { type ModelReference, Provider, WorkingDay } from "@kernel/domain/vocabulary";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Gateway, gatewayOf } from "@kernel/kernel/gateway/Gateway";
import { PriceLists } from "@kernel/kernel/gateway/priceList";
import { typeSafeDecisions } from "@kernel/kernel/gateway/providers/typeSafe";
import { packLayer } from "@kernel/kernel/pack";
import { Record, recordOf } from "@kernel/kernel/record/Record";
import { Settings } from "@kernel/kernel/settings/Settings";
import { imageOf, intakeDefinition } from "@kernel/kernel/workflows/scoring";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { stubBundleVersion, stubModels, stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { Cause, Effect, Layer, Option, Result, Schema } from "effect";
import { AiError, DecisionModel } from "effect/ai";
import { TestClock } from "effect/testing";
import { syntheticPng } from "./fixtures/syntheticPng.js";

type Stub = typeof stubPack;

// ── What the environment holds, read once through @kernel/config ───

/**
 * Each config read on its own, absent when it does not read: a config that fails for one route (an empty
 * `OPENCODE_GO_BASE_URL`, say) never skips the other route's test.
 */
const typeSafeConfig = Effect.runSync(
  Effect.option(
    Effect.provide(
      Effect.gen(function* () {
        return yield* TypeSafeConfig;
      }),
      TypeSafeConfig.layer,
    ),
  ),
);
const openCodeGoConfig = Effect.runSync(
  Effect.option(
    Effect.provide(
      Effect.gen(function* () {
        return yield* OpenCodeGoConfig;
      }),
      OpenCodeGoConfig.layer,
    ),
  ),
);
const bootstrapConfig = Effect.runSync(
  Effect.option(
    Effect.provide(
      Effect.gen(function* () {
        return yield* BootstrapConfig;
      }),
      BootstrapConfig.layer,
    ),
  ),
);

/** The models file, when `MODELS_FILE` is set: read, or refused. */
const models: Option.Option<Option.Option<ModelsFile>> = Option.flatMap(bootstrapConfig, ({ models }) =>
  models._tag === "None"
    ? Option.none()
    : Option.some(models._tag === "Read" ? Option.some(models.models) : Option.none()),
);

const typeSafeKey = Option.flatMap(typeSafeConfig, (config) => config.apiKey);
const openCodeGoKey = Option.flatMap(openCodeGoConfig, (config) => config.apiKey);

const skipTypeSafe = Option.isNone(models) || Option.isNone(typeSafeKey);
const skipOpenCodeGo = Option.isNone(models) || Option.isNone(openCodeGoKey);

/** The models file's scoring entry; fails the test when `MODELS_FILE` does not read. */
const scoringEntry = (): ModelsFile["scoring"] => {
  const file = Option.flatten(models);
  if (Option.isNone(file)) return assert.fail("MODELS_FILE did not read as a models file");
  return file.value.scoring;
};

const decodeProvider = Schema.decodeUnknownOption(Provider);

/** `<provider>:<model-id>`, split at the first `:`. */
const referenceOf = (text: string): ModelReference => {
  const at = text.indexOf(":");
  const provider = decodeProvider(at < 0 ? "" : text.slice(0, at));
  const modelId = text.slice(at + 1);
  if (Option.isNone(provider) || modelId === "") return assert.fail("the scoring reference is not <provider>:<id>");
  return { provider: provider.value, modelId };
};

const priceOf = (text: string): number => {
  const price = microUsdPerMillionOf(text);
  return price === undefined ? assert.fail("a scoring price is not a decimal") : price;
};

// ── The gateway in live mode ────────────────────────────────────────

const priceListVersionId = PriceListVersionId.make("01937a00-0000-7000-8000-0000000000c9");

const gatewayEnv = (reference: ModelReference, inputPrice: number, outputPrice: number) => {
  const base = Layer.mergeAll(Calendar.fixed(WorkingDay.make(3)), packLayer(stubPack));
  const services = Layer.mergeAll(
    Record.layer,
    Settings.fixed({
      bundle: stubBundleVersion,
      policy: stubPolicyVersion,
      models: { ...stubModels, scoring: reference },
    }),
    PriceLists.fixed({
      priceListVersionId,
      prices: [
        {
          ...reference,
          inputMicroUsdPerMillion: inputPrice,
          outputMicroUsdPerMillion: outputPrice,
          maxOutputTokens: 1_000_000,
        },
      ],
    }),
  ).pipe(Layer.provideMerge(base));
  return Gateway.layer({ mode: "live" }).pipe(Layer.provideMerge(services));
};

/**
 * Prints a line on the test's standard output. `@effect/vitest` swallows Effect's logs (its `TestConsole`), so the
 * result the orchestrator records is printed directly. Only tags, status codes and numbers are ever passed in.
 */
const print = (label: string, values: { readonly [key: string]: string | number | undefined }) =>
  Effect.sync(() => console.log(`${label} ${JSON.stringify(values)}`));

/** An `AiError` reduced to what may be printed: its reason's tag and the HTTP status, if any. */
const printable = (error: AiError.AiError) => {
  const http = (error.reason as { readonly http?: { readonly response?: { readonly status?: number } } }).http;
  return { reason: error.reason._tag, status: http?.response?.status };
};

layer(freshDatabaseLayer("gateway_typesafe_live"), { timeout: 120_000 })("TypeSafe live", (it) => {
  it.effect.skipIf(skipTypeSafe)(
    "live scoring through TypeSafe's own API (skipped without TYPESAFE_API_KEY and MODELS_FILE)",
    () => {
      const entry = scoringEntry();
      const reference = referenceOf(entry.reference);
      assert.strictEqual(reference.provider, "typesafe");
      const jobId = JobId.make(Bun.randomUUIDv7());
      return Effect.gen(function* () {
        const record = yield* recordOf<Stub>();
        const imageId = yield* record.storeImage(syntheticPng(28), "image/png");
        const gateway = yield* gatewayOf<Stub>();
        const result = yield* TestClock.withLive(
          gateway.score({
            subject: { _tag: "Job", jobId },
            step: "intake",
            purpose: "live",
            definition: intakeDefinition,
            images: [imageId],
            input: (images) => ({ image: imageOf(images) }),
          }),
        ).pipe(
          Effect.tapError((error) =>
            Effect.flatMap(record.eventsOfJob(jobId), (stored) =>
              print("typesafe live scoring failed", {
                tag: error._tag,
                failures: stored
                  .flatMap((s) => (s.event._tag === "ModelCallFailed" ? [s.event.failure] : []))
                  .join(","),
              }),
            ),
          ),
        );
        const probability = result.answers.legible.probability;
        assert.isAtLeast(probability, 0);
        assert.isAtMost(probability, 1);
        const stored = (yield* record.eventsOfJob(jobId)).map((s) => s.event);
        assert.deepStrictEqual(
          stored.map((e) => e._tag),
          ["ModelCallStarted", "ModelCallMetered"],
        );
        const metered = stored[1];
        assert.isTrue(metered?._tag === "ModelCallMetered" && metered.providerReported);
        if (metered?._tag !== "ModelCallMetered") return;
        assert.isDefined(metered.cost);
        yield* print("typesafe live scoring", {
          probability,
          inputTokens: metered.inputTokens?.value,
          outputTokens: metered.outputTokens?.value,
          microUsd: metered.cost?.microUsd,
        });
      }).pipe(Effect.provide(gatewayEnv(reference, priceOf(entry.inputPrice), priceOf(entry.outputPrice))));
    },
    // Up to three attempts under the 20 s scoring timeout, with 3 s of backoff between them.
    90_000,
  );

  it.effect.skipIf(skipOpenCodeGo)(
    "probe of OpenCode Go's endpoint with the TypeSafe protocol (skipped without OPENCODE_GO_API_KEY and MODELS_FILE)",
    () => {
      const entry = scoringEntry();
      const reference = referenceOf(entry.reference);
      return Effect.gen(function* () {
        if (Option.isNone(openCodeGoConfig) || Option.isNone(openCodeGoKey)) return assert.fail("no key");
        const provider = typeSafeDecisions({ apiUrl: openCodeGoConfig.value.baseUrl, apiKey: openCodeGoKey.value });
        const bytes = syntheticPng(63);
        const outcome = yield* TestClock.withLive(
          DecisionModel.decideSettled(intakeDefinition, {
            input: { image: { mediaType: "image/png", data: bytes } },
          }).pipe(Effect.provide(provider(reference.modelId, {})), Effect.timeout("30 seconds")),
        ).pipe(
          Effect.map((response) => {
            const legible = response.outcomes.legible;
            return Result.isSuccess(legible)
              ? { result: "answered", probability: legible.success.probability }
              : { result: "unanswered", reason: legible.failure._tag };
          }),
          Effect.catch((error) =>
            Effect.succeed(
              AiError.isAiError(error)
                ? { result: "failed", ...printable(error) }
                : { result: "failed", reason: Cause.isTimeoutError(error) ? "timeout" : "other" },
            ),
          ),
        );
        yield* print("opencode-go typesafe-protocol probe", outcome);
      });
    },
    60_000,
  );
});
