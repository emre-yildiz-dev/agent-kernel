/**
 * Live calls of the Bedrock provider (story 27, REQ-143, REQ-487). Skipped unless credentials and a `MODELS_FILE` with
 * a Bedrock reference (student or teacher) are present: `BEDROCK_CREDENTIALS_MODE=explicit` with both keys, or
 * `BEDROCK_CREDENTIALS_MODE=api-key` with `AWS_BEARER_TOKEN_BEDROCK` (sent as a bearer token). CI and every run without
 * them report it as skipped. Every value is read through `@kernel/config`: the region and keys from the environment, the
 * reference, its prices and its maximum output from `MODELS_FILE`. The gateway uses its default registry, so the call
 * goes to Bedrock through the fetch transport.
 *
 * It prints only tags, status codes and numbers: no header, no response text, no key.
 *
 * - (a) A 1,568 x 1,568 PNG through `Gateway.run` extraction: Bedrock's reported input tokens against the setting
 *   `imageEstimateTokens`; then a decision run, whose ending must be `Proposed` (REQ-487 live).
 * - (b) An image just under 3 MB (3,000,000 bytes).
 */
import { deflateSync } from "node:zlib";
import { assert, layer } from "@effect/vitest";
import { BedrockConfig } from "@kernel/config/BedrockConfig";
import { BootstrapConfig, microUsdPerMillionOf } from "@kernel/config/BootstrapConfig";
import { ConfigCheckFailed } from "@kernel/config/ConfigCheckFailed";
import { type ImageId, JobId, PriceListVersionId } from "@kernel/domain/ids";
import { type ModelReference, Provider, WorkingDay } from "@kernel/domain/vocabulary";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Gateway, gatewayOf } from "@kernel/kernel/gateway/Gateway";
import { PriceLists } from "@kernel/kernel/gateway/priceList";
import { packLayer } from "@kernel/kernel/pack";
import { Record, recordOf } from "@kernel/kernel/record/Record";
import { Settings } from "@kernel/kernel/settings/Settings";
import { defaultSettingValues } from "@kernel/kernel/settings/SettingValues";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { stubBundleVersion, stubModels, stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { Effect, Layer, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { syntheticPng } from "./fixtures/syntheticPng.js";

type Stub = typeof stubPack;

// ── What the environment holds, read once through @kernel/config ───

const bedrockConfig = Effect.runSync(
  Effect.option(
    Effect.provide(
      Effect.gen(function* () {
        return yield* BedrockConfig;
      }),
      BedrockConfig.layer,
    ),
  ).pipe(
    // A config rule's refusal (say api-key mode with the key pair still set) skips the test and says which rule:
    // the rule's constant message only, never a value.
    Effect.catchDefect((defect) =>
      Effect.sync(() => {
        if (defect instanceof ConfigCheckFailed) console.log(`bedrock live skipped: ${defect.message}`);
        return Option.none();
      }),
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

const decodeProvider = Schema.decodeUnknownOption(Provider);

/** `<provider>:<model-id>`, split at the first `:` (the bootstrap's rule). */
const referenceOf = (text: string): ModelReference | undefined => {
  const at = text.indexOf(":");
  const provider = decodeProvider(at < 0 ? "" : text.slice(0, at));
  const modelId = text.slice(at + 1);
  return Option.isNone(provider) || modelId === "" ? undefined : { provider: provider.value, modelId };
};

/** The models file's first Bedrock entry (student, then teacher), with its reference. */
const bedrockEntry = Option.flatMap(bootstrapConfig, ({ models }) => {
  if (models._tag !== "Read") return Option.none();
  for (const entry of [models.models.student, models.models.teacher]) {
    const reference = referenceOf(entry.reference);
    if (reference?.provider === "bedrock") return Option.some({ entry, reference });
  }
  return Option.none();
});

/** Credentials the live call can use: the key pair in explicit mode, or the Bedrock API key in api-key mode. */
const credentialsPresent = Option.exists(bedrockConfig, (config) => {
  switch (config.credentialsMode) {
    case "explicit":
      return Option.isSome(config.accessKeyId) && Option.isSome(config.secretAccessKey);
    case "api-key":
      return Option.isSome(config.apiKey);
    case "iam-role":
      return false;
  }
});

const skip = !credentialsPresent || Option.isNone(bedrockEntry);

/** Prints tags, status codes and numbers only. `@effect/vitest` swallows Effect's logs. */
const print = (label: string, values: { readonly [key: string]: string | number | undefined }) =>
  Effect.sync(() => console.log(`${label} ${JSON.stringify(values)}`));

// ── Images ──────────────────────────────────────────────────────────

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

const crc32 = (bytes: Uint8Array): number => {
  let c = 0xffffffff;
  for (const byte of bytes) c = (CRC_TABLE[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

const chunk = (type: string, data: Uint8Array): Uint8Array => {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
};

/**
 * A grayscale-with-alpha PNG of random pixels, which does not compress: 1,568 pixels wide and `height` high, so its
 * size is close to `height x (1,568 x 2 + 1)` bytes.
 */
const noisePng = (height: number): Uint8Array => {
  const width = 1568;
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header[8] = 8;
  header[9] = 4; // grayscale with alpha
  const raw = new Uint8Array(height * (width * 2 + 1));
  for (let offset = 0; offset < raw.length; offset += 65_536) {
    crypto.getRandomValues(raw.subarray(offset, Math.min(raw.length, offset + 65_536)));
  }
  for (let y = 0; y < height; y++) raw[y * (width * 2 + 1)] = 0; // filter: none
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", new Uint8Array(deflateSync(raw, { level: 9 }))),
    chunk("IEND", new Uint8Array()),
  ];
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

// ── The gateway in live mode, on its default registry ───────────────

const priceListVersionId = PriceListVersionId.make("01937a00-0000-7000-8000-0000000000e9");

const gatewayEnv = () => {
  const found = Option.getOrThrow(bedrockEntry);
  const price = (text: string) => microUsdPerMillionOf(text) ?? assert.fail("a Bedrock price is not a decimal");
  const base = Layer.mergeAll(Calendar.fixed(WorkingDay.make(3)), packLayer(stubPack));
  const services = Layer.mergeAll(
    Record.layer,
    Settings.fixed({
      bundle: { ...stubBundleVersion, bundle: { ...stubBundleVersion.bundle, model: found.reference } },
      policy: stubPolicyVersion,
      models: stubModels,
    }),
    PriceLists.fixed({
      priceListVersionId,
      prices: [
        {
          ...found.reference,
          inputMicroUsdPerMillion: price(found.entry.inputPrice),
          outputMicroUsdPerMillion: price(found.entry.outputPrice),
          maxOutputTokens: found.entry.maxOutputTokens,
        },
      ],
    }),
  ).pipe(Layer.provideMerge(base));
  return Gateway.layer({ mode: "live" }).pipe(Layer.provideMerge(services));
};

const extract = (jobId: JobId, imageId: ImageId) =>
  Effect.flatMap(gatewayOf<Stub>(), (gateway) =>
    TestClock.withLive(
      gateway.run({
        identity: "extraction",
        input: { jobId, imageId, budgetLimit: 50_000 },
        images: [imageId],
        level: "student",
        purpose: "live",
        subject: { _tag: "Job", jobId },
        step: "extract/student",
      }),
    ),
  );

/** The job's metered numbers and failure literals, printable. */
const meteredOf = (jobId: JobId) =>
  Effect.gen(function* () {
    const record = yield* recordOf<Stub>();
    const stored = (yield* record.eventsOfJob(jobId)).map((s) => s.event);
    const metered = stored.find((e) => e._tag === "ModelCallMetered");
    return {
      inputTokens: metered?._tag === "ModelCallMetered" ? metered.inputTokens?.value : undefined,
      inputLabel: metered?._tag === "ModelCallMetered" ? metered.inputTokens?.label : undefined,
      outputTokens: metered?._tag === "ModelCallMetered" ? metered.outputTokens?.value : undefined,
      microUsd: metered?._tag === "ModelCallMetered" ? metered.cost?.microUsd : undefined,
      costLabel: metered?._tag === "ModelCallMetered" ? metered.cost?.label : undefined,
      failures: stored.flatMap((e) => (e._tag === "ModelCallFailed" ? [e.failure] : [])).join(","),
    };
  });

layer(freshDatabaseLayer("gateway_bedrock_live"), { timeout: 300_000 })("Bedrock live", (it) => {
  it.effect.skipIf(skip)(
    "live extraction and decision on Bedrock (skipped without AWS credentials and MODELS_FILE)",
    () =>
      Effect.gen(function* () {
        const record = yield* recordOf<Stub>();

        // (a) The largest accepted side, then a decision.
        const jobId = JobId.make(Bun.randomUUIDv7());
        const imageId = yield* record.storeImage(syntheticPng(27, 1568, 1568), "image/png");
        const extraction = yield* extract(jobId, imageId);
        const a = yield* meteredOf(jobId);
        yield* print("bedrock live extraction 1568px", {
          ending: extraction.ending._tag,
          ...a,
          imageEstimateTokens: defaultSettingValues.imageEstimateTokens,
        });
        assert.strictEqual(a.inputLabel, "reported");
        assert.strictEqual(a.costLabel, "converted");

        const decisionJob = JobId.make(Bun.randomUUIDv7());
        const decision = yield* Effect.flatMap(gatewayOf<Stub>(), (gateway) =>
          TestClock.withLive(
            gateway.run({
              identity: "decision",
              input: {
                jobId: decisionJob,
                topic: "books",
                size: 3,
                policyVersionId: stubPolicyVersion.policyVersionId,
                precedentIds: [],
                budgetLimit: 50_000,
              },
              level: "student",
              purpose: "live",
              subject: { _tag: "Job", jobId: decisionJob },
              step: "decide/student",
            }),
          ),
        );
        yield* print("bedrock live decision", { ending: decision.ending._tag, ...(yield* meteredOf(decisionJob)) });
        assert.strictEqual(decision.ending._tag, "Proposed");

        // (b) Just under 3 MB.
        const large = noisePng(950);
        assert.isBelow(large.length, 3_000_000);
        assert.isAbove(large.length, 2_900_000);
        const largeJob = JobId.make(Bun.randomUUIDv7());
        const largeId = yield* record.storeImage(large, "image/png");
        const largeRun = yield* extract(largeJob, largeId);
        yield* print("bedrock live extraction near 3 MB", {
          bytes: large.length,
          ending: largeRun.ending._tag,
          ...(yield* meteredOf(largeJob)),
        });
        // Bedrock took the image: the run's call was metered with the provider's report, and no call failed (the
        // failure literal, if any, is printed above; never provider text).
        const largeEvents = (yield* record.eventsOfJob(largeJob)).map((s) => s.event);
        const largeMetered = largeEvents.find((e) => e._tag === "ModelCallMetered" && e.callId === largeRun.callId);
        assert.isTrue(
          largeMetered?._tag === "ModelCallMetered" && largeMetered.providerReported,
          "the near-3 MB call was metered with provider-reported usage",
        );
        assert.isFalse(
          largeEvents.some((e) => e._tag === "ModelCallFailed"),
          "no call of the near-3 MB run failed",
        );
      }).pipe(Effect.provide(gatewayEnv())),
    // Three runs of up to three attempts each under the 60 s student timeout, with backoffs between them.
    600_000,
  );
});
