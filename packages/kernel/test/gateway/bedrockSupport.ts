/**
 * What the Bedrock tests share (story 27): the stub config with placeholder keys, the registry override that puts the
 * real `@effect/ai-amazon-bedrock` provider over the in-process stub transport, the test prices, readers of a Converse
 * request, the UTC day helpers on `TestClock`, and a seeded day's spend.
 *
 * No key is real: the stub tests use the literal placeholders `stub-access-key` and `stub-secret`. No request leaves
 * the process: the override hands the client the stub's `HttpClient`, never `FetchHttpClient`, and explicit mode never
 * touches the AWS credential chain.
 */
import type { BedrockConfigShape } from "@kernel/config/BedrockConfig";
import { CallId, type JobId, PriceListVersionId } from "@kernel/domain/ids";
import type { ModelReference } from "@kernel/domain/vocabulary";
import type { PriceList } from "@kernel/kernel/gateway/priceList";
import type { ProviderOverrides } from "@kernel/kernel/gateway/providers";
import { bedrockModels } from "@kernel/kernel/gateway/providers/bedrock";
import { Record } from "@kernel/kernel/record/Record";
import type { BedrockStub } from "@kernel/test-utils/bedrockStub";
import { bodyOf } from "@kernel/test-utils/bedrockStub";
import { Effect, Option, Redacted } from "effect";
import type { HttpClientRequest } from "effect/http";
import { TestClock } from "effect/testing";

/** Explicit mode with placeholder keys; `sessionToken` only when a test asks for one. */
export const stubConfig = (sessionToken?: string): BedrockConfigShape => ({
  region: "us-east-1",
  credentialsMode: "explicit",
  accessKeyId: Option.some(Redacted.make("stub-access-key")),
  secretAccessKey: Option.some(Redacted.make("stub-secret")),
  sessionToken: sessionToken === undefined ? Option.none() : Option.some(Redacted.make(sessionToken)),
  apiKey: Option.none(),
});

/** API-key mode with a placeholder Bedrock API key and no key pair, as `BedrockConfig` requires. */
export const stubApiKeyConfig = (apiKey: string): BedrockConfigShape => ({
  region: "us-east-1",
  credentialsMode: "api-key",
  accessKeyId: Option.none(),
  secretAccessKey: Option.none(),
  sessionToken: Option.none(),
  apiKey: Option.some(Redacted.make(apiKey)),
});

/** The registry override: Bedrock's real provider over `stub`. */
export const bedrockOver = (stub: BedrockStub, config: BedrockConfigShape = stubConfig()): ProviderOverrides => ({
  bedrock: bedrockModels({ config, http: stub.layer }),
});

/** A Bedrock reference for the tests. Model ids live in tests only (INV-10). */
export const bedrockReference: ModelReference = { provider: "bedrock", modelId: "test-bedrock-model" };

export const priceListVersionId = PriceListVersionId.make("01937a00-0000-7000-8000-0000000000e1");

/** 3 USD per million input tokens and 15 per million output, a maximum output of 64,000, for each reference. */
export const pricesOf = (...references: ReadonlyArray<ModelReference>): PriceList => ({
  priceListVersionId,
  prices: references.map((reference) => ({
    ...reference,
    inputMicroUsdPerMillion: 3_000_000,
    outputMicroUsdPerMillion: 15_000_000,
    maxOutputTokens: 64_000,
  })),
});

/** The Converse request a stub request carried. */
export interface ConverseBody {
  readonly messages: ReadonlyArray<{
    readonly role: string;
    readonly content: ReadonlyArray<{ readonly [key: string]: unknown }>;
  }>;
  readonly toolConfig?: {
    readonly tools: ReadonlyArray<{ readonly toolSpec: { readonly name: string } }>;
    readonly toolChoice?: { readonly tool?: { readonly name: string }; readonly any?: unknown };
  };
  readonly outputConfig?: {
    readonly textFormat?: {
      readonly type: string;
      readonly structure: {
        readonly jsonSchema: { readonly schema: string; readonly name: string; readonly description?: string };
      };
    };
  };
  readonly inferenceConfig?: { readonly maxTokens?: number };
}

/** The native structured-output format a Converse request asked for: its object name and its parsed JSON schema. */
export const textFormatOf = (request: HttpClientRequest.HttpClientRequest) => {
  const textFormat = converseOf(request).outputConfig?.textFormat;
  return textFormat === undefined
    ? undefined
    : {
        type: textFormat.type,
        name: textFormat.structure.jsonSchema.name,
        schema: JSON.parse(textFormat.structure.jsonSchema.schema) as {
          readonly properties?: { readonly [key: string]: unknown };
          readonly required?: ReadonlyArray<string>;
        },
      };
};

export const converseOf = (request: HttpClientRequest.HttpClientRequest): ConverseBody =>
  bodyOf(request) as unknown as ConverseBody;

/** Every image block of a Converse request: its format and its base64 bytes. */
export const imageBlocksOf = (request: HttpClientRequest.HttpClientRequest) =>
  converseOf(request).messages.flatMap((message) =>
    message.content.flatMap((block) => {
      const image = block.image as { readonly format: string; readonly source: { readonly bytes: string } } | undefined;
      return image === undefined ? [] : [image];
    }),
  );

/** The model id in a request's path, decoded (the client encodes it with `encodeURIComponent`). */
export const modelIdOfPath = (request: HttpClientRequest.HttpClientRequest): string | undefined => {
  const match = /\/model\/([^/]+)\/converse$/.exec(new URL(request.url).pathname);
  return match?.[1] === undefined ? undefined : decodeURIComponent(match[1]);
};

export const sha256Hex = (bytes: Uint8Array): string => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

export const sha256OfBase64 = (data: string): string => sha256Hex(new Uint8Array(Buffer.from(data, "base64")));

const DAY = 24 * 60 * 60 * 1000;

/**
 * Moves the test clock to `minute` minutes into UTC day `day` (days since 1970-01-01). Every test of a file shares its
 * database, so each cap scenario uses a day of its own: spend seeded on one day never caps another test. Keep `day`
 * small: moving the clock far ahead (tens of thousands of days) stalls the test, as every pending timer up to the new
 * time is run.
 */
export const atDay = (day: number, minute = 12 * 60) => TestClock.setTime(day * DAY + minute * 60_000);

/**
 * Appends a metered call of `provider` costing `microUsd` for `jobId`, as the gateway would have recorded it: its
 * `ModelCallStarted`, then its `ModelCallMetered`, both stamped with the test clock's time.
 */
export const seedSpend = (a: {
  readonly jobId: JobId;
  readonly microUsd: number;
  readonly reference: ModelReference;
}) =>
  Effect.gen(function* () {
    const record = yield* Record;
    const callId = CallId.make(Bun.randomUUIDv7());
    const subject = { _tag: "Job" as const, jobId: a.jobId };
    yield* record.append({
      jobId: a.jobId,
      event: {
        _tag: "ModelCallStarted",
        callId,
        subject,
        step: "extract/student",
        purpose: "live",
        model: a.reference,
        scoring: false,
      } as never,
    });
    yield* record.append({
      jobId: a.jobId,
      event: {
        _tag: "ModelCallMetered",
        callId,
        purpose: "live",
        inputTokens: { value: 1, label: "reported", source: "provider" },
        outputTokens: { value: 1, label: "reported", source: "provider" },
        cost: { microUsd: a.microUsd, label: "converted", priceListVersionId },
        providerReported: true,
      } as never,
    });
  });
