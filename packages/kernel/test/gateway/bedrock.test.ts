/**
 * The Bedrock provider's pure and request-level parts (story 27): the Converse request a structured-output call with
 * an image builds (REQ-143), the provider codec the gateway re-decodes with (REQ-487), the UTC day of the daily cap
 * (REQ-147), the session token in explicit mode, the bearer token in api-key mode, and the output cap the default run
 * budget buys.
 *
 * The real `@effect/ai-amazon-bedrock` provider runs over the in-process stub transport of `@kernel/test-utils`, with
 * placeholder keys: no request leaves the process, and the AWS credential chain is never touched.
 */

import { AmazonBedrockClient, AmazonBedrockLanguageModel } from "@effect/ai-amazon-bedrock";
import { assert, describe, expect, it } from "@effect/vitest";
import { strict } from "@kernel/domain/decode";
import { outputCapOf } from "@kernel/kernel/gateway/budget";
import { reachedCap, utcDayOf } from "@kernel/kernel/gateway/dailyCap";
import { ProviderUnavailable } from "@kernel/kernel/gateway/errors";
import { providerCodecs } from "@kernel/kernel/gateway/providers";
import {
  BedrockCryptoLive,
  bedrock,
  bedrockModels,
  type ChainCredentials,
} from "@kernel/kernel/gateway/providers/bedrock";
import { converseResponse, errorResponse, objectAnswer, stubBedrock } from "@kernel/test-utils/bedrockStub";
import { stubPack } from "@kernel/test-utils/stubPack";
import { Cause, ConfigProvider, DateTime, Effect, Exit, Layer, Logger, Schema } from "effect";
import { AiError, Decision, DecisionModel, LanguageModel } from "effect/ai";
import { TestClock } from "effect/testing";
import {
  bedrockReference,
  converseOf,
  imageBlocksOf,
  modelIdOfPath,
  pricesOf,
  sha256Hex,
  sha256OfBase64,
  stubApiKeyConfig,
  stubConfig,
  textFormatOf,
} from "./bedrockSupport.js";
import { syntheticPng } from "./fixtures/syntheticPng.js";

const Reading = stubPack.schemas.extraction.proposal;
const Ruling = stubPack.schemas.decision.proposal;
const aRuling = { outcome: "yes", ruleId: "r1", reason: "Rule r1 covers books.", confidence: 0.9 };

/** Whether a JSON schema admits `null`: `type` is or holds `"null"`, or a branch of `anyOf`/`oneOf` does. */
const allowsNull = (schema: unknown): boolean => {
  if (typeof schema !== "object" || schema === null) return false;
  const { type, anyOf, oneOf } = schema as { type?: unknown; anyOf?: unknown; oneOf?: unknown };
  if (type === "null" || (Array.isArray(type) && type.includes("null"))) return true;
  return [anyOf, oneOf].some((branches) => Array.isArray(branches) && branches.some(allowsNull));
};

/** One `generateObject` of the stub reading over the stub, with an image file part and the given output cap. */
const readImage = (bytes: Uint8Array, respond: Parameters<typeof stubBedrock>[0], outputCap?: number, token?: string) =>
  Effect.gen(function* () {
    const stub = stubBedrock(respond);
    const layerOf = yield* bedrockModels({ config: stubConfig(token), http: stub.layer });
    const exit = yield* Effect.exit(
      LanguageModel.generateObject({
        prompt: [
          { role: "system", content: "Read the topic and the size." },
          {
            role: "user",
            content: [
              { type: "text", text: "{}" },
              { type: "file", mediaType: "image/png", data: bytes },
            ],
          },
        ],
        schema: Reading,
      }).pipe(Effect.provide(layerOf(bedrockReference.modelId, outputCap === undefined ? {} : { outputCap }))),
    );
    return { stub, exit };
  });

describe("the Bedrock provider over the stub", () => {
  it.effect("REQ-143: the image is a Converse image block of the stored bytes, the object is asked for natively", () =>
    Effect.gen(function* () {
      const bytes = syntheticPng(7);
      const { stub, exit } = yield* readImage(
        bytes,
        () => objectAnswer({ topic: "books", size: 3 }, { inputTokens: 1_234, outputTokens: 567 }),
        3_333,
      );
      assert.isTrue(Exit.isSuccess(exit));
      if (Exit.isSuccess(exit)) assert.deepStrictEqual(exit.value.value, { topic: "books", size: 3 });
      assert.strictEqual(stub.requests.length, 1);
      const [request] = stub.requests;
      if (request === undefined) return;
      assert.strictEqual(request.method, "POST");
      assert.strictEqual(modelIdOfPath(request), bedrockReference.modelId);
      const images = imageBlocksOf(request);
      assert.strictEqual(images.length, 1);
      assert.strictEqual(images[0]?.format, "png");
      // The bytes as stored: the base64 decodes to the same SHA-256, byte for byte.
      assert.strictEqual(sha256OfBase64(images[0]?.source.bytes ?? ""), sha256Hex(bytes));
      const body = converseOf(request);
      // Native structured output: the schema travels as outputConfig.textFormat, and no tool is offered or forced.
      assert.isUndefined(body.toolConfig);
      assert.strictEqual(textFormatOf(request)?.name, "StubReading");
      assert.strictEqual(body.inferenceConfig?.maxTokens, 3_333);
      // No URL, no trace header: the request holds the bytes and nothing points elsewhere.
      assert.notInclude(JSON.stringify({ ...body, messages: [] }), "http");
      assert.isUndefined(request.headers.traceparent);
      assert.isUndefined(request.headers.b3);
      assert.match(request.headers.authorization ?? "", /^AWS4-HMAC-SHA256 Credential=stub-access-key\//);
    }),
  );

  it.effect("native structured output: outputConfig.textFormat holds the codec's JSON schema, no forced tool", () =>
    Effect.gen(function* () {
      const stub = stubBedrock(() => objectAnswer({ ...aRuling, precedent: null }));
      const layerOf = yield* bedrockModels({ config: stubConfig(), http: stub.layer });
      const exit = yield* Effect.exit(
        LanguageModel.generateObject({ prompt: "Rule on the reading.", schema: Ruling }).pipe(
          Effect.provide(layerOf(bedrockReference.modelId, {})),
        ),
      );
      assert.isTrue(Exit.isSuccess(exit));
      const request = stub.requests[0];
      assert.isDefined(request);
      if (request === undefined) return;
      const body = converseOf(request);
      // Sonnet 5.5 and Opus 5.5 on Bedrock refuse toolChoice of type tool or any: none is sent, nor any tool.
      assert.isUndefined(body.toolConfig);
      assert.notInclude(JSON.stringify(body), "toolChoice");
      const format = textFormatOf(request);
      assert.strictEqual(format?.type, "json_schema");
      assert.strictEqual(format?.name, "StubRuling");
      // The schema is toCodecAnthropic's: the optional precedent is required and nullable.
      assert.include(format?.schema.required ?? [], "precedent");
      assert.isTrue(allowsNull(format?.schema.properties?.precedent), "precedent's type admits null");
    }),
  );

  it.effect("REQ-143: with no output cap the request carries no inferenceConfig", () =>
    Effect.gen(function* () {
      const { stub } = yield* readImage(syntheticPng(8), () => objectAnswer({ topic: "a", size: 1 }));
      const request = stub.requests[0];
      assert.isDefined(request);
      if (request !== undefined) assert.isUndefined(converseOf(request).inferenceConfig);
    }),
  );

  it.effect("explicit mode with a session token signs with x-amz-security-token (value never printed)", () =>
    Effect.gen(function* () {
      const token = `stub-session-token-${Bun.randomUUIDv7()}`;
      const { stub } = yield* readImage(syntheticPng(9), () => objectAnswer({ topic: "a", size: 1 }), undefined, token);
      const headers = stub.requests[0]?.headers ?? {};
      assert.isTrue("x-amz-security-token" in headers, "the session token header is present");
      assert.isTrue(headers["x-amz-security-token"] === token, "it carries the configured token");
      assert.include(headers.authorization ?? "", "x-amz-security-token");
      // Without a token, no header.
      const plain = yield* readImage(syntheticPng(9), () => objectAnswer({ topic: "a", size: 1 }));
      assert.isFalse("x-amz-security-token" in (plain.stub.requests[0]?.headers ?? {}));
    }),
  );

  it.effect("REQ-144: a 400's message is in the raw AiError of the binding (the control of the sealed test)", () =>
    Effect.gen(function* () {
      const secret = `PLANTED-bedrock-raw-${Bun.randomUUIDv7()}`;
      const { exit } = yield* readImage(syntheticPng(10), () => errorResponse(400, `bad request ${secret}`));
      assert.isTrue(Exit.isFailure(exit));
      if (Exit.isFailure(exit)) {
        const error = exit.cause.reasons.find((reason) => reason._tag === "Fail");
        const failure = error?._tag === "Fail" ? error.error : undefined;
        assert.isTrue(AiError.isAiError(failure));
        assert.include(JSON.stringify(failure) + String((failure as Error).message), secret);
      }
    }),
  );

  it.effect("the decision half refuses every call, non-retryable, with no request", () =>
    Effect.gen(function* () {
      const stub = stubBedrock(() => converseResponse([]));
      const layerOf = yield* bedrockModels({ config: stubConfig(), http: stub.layer });
      const definition = Decision.make({
        input: Schema.Struct({ text: Schema.String }),
        decisions: { legible: Decision.probability({ instructions: "Legible" }) },
      });
      const error = yield* Effect.flip(
        DecisionModel.decideSettled(definition, { input: { text: "x" } }).pipe(
          Effect.provide(layerOf(bedrockReference.modelId, {})),
        ),
      );
      assert.strictEqual(error.reason._tag, "InvalidRequestError");
      assert.strictEqual(stub.requests.length, 0);
    }),
  );
});

describe("credentials and trace headers (ported from the template's BedrockLive.test.ts)", () => {
  const chainCredentials: ChainCredentials = {
    accessKeyId: "ASIACHAINEXAMPLE",
    secretAccessKey: "chain-secret",
    sessionToken: "chain-token",
  };
  const iamRole = { ...stubConfig(), credentialsMode: "iam-role" as const };
  const read = (provider: Layer.Layer<LanguageModel.LanguageModel>) =>
    LanguageModel.generateObject({ prompt: "x", schema: Reading }).pipe(Effect.provide(provider));
  const answer = () => objectAnswer({ topic: "a", size: 1 });

  it.effect("IAM-role mode plugs the chain in: called once, cached across the calls of one resolution", () =>
    Effect.gen(function* () {
      const stub = stubBedrock(answer);
      let calls = 0;
      const layerOf = yield* bedrockModels({
        config: iamRole,
        http: stub.layer,
        credentialChain: async () => {
          calls += 1;
          return chainCredentials;
        },
      });
      for (let i = 0; i < 3; i++) yield* read(layerOf(bedrockReference.modelId, {}));
      expect(stub.requests).toHaveLength(3);
      expect(calls).toBe(1);
      for (const request of stub.requests) {
        expect(request.headers.authorization).toMatch(/Credential=ASIACHAINEXAMPLE\//);
        expect(request.headers["x-amz-security-token"] === "chain-token").toBe(true);
      }
    }),
  );

  it.effect("a FAILED lookup is not cached: nothing is sent, and the next call asks again", () =>
    Effect.gen(function* () {
      const stub = stubBedrock(answer);
      let calls = 0;
      const layerOf = yield* bedrockModels({
        config: iamRole,
        http: stub.layer,
        credentialChain: async () => {
          calls += 1;
          if (calls === 1) throw new Error("instance metadata said: PLANTED-chain-error");
          return chainCredentials;
        },
      });
      const first = yield* Effect.flip(read(layerOf(bedrockReference.modelId, {})));
      expect(first.reason._tag).toBe("AuthenticationError");
      expect(JSON.stringify(first)).not.toContain("PLANTED-chain-error");
      expect(stub.requests, "nothing was sent without credentials").toHaveLength(0);
      yield* read(layerOf(bedrockReference.modelId, {}));
      expect(calls).toBe(2);
      expect(stub.requests).toHaveLength(1);
    }),
  );

  it.effect("credentials are cached no longer than their expiry less a minute, and at most five minutes", () =>
    Effect.gen(function* () {
      const stub = stubBedrock(answer);
      let calls = 0;
      let expiration: Date | undefined;
      const layerOf = yield* bedrockModels({
        config: iamRole,
        http: stub.layer,
        credentialChain: async () => {
          calls += 1;
          return expiration === undefined ? chainCredentials : { ...chainCredentials, expiration };
        },
      });
      const call = read(layerOf(bedrockReference.modelId, {}));
      expiration = new Date(90_000);
      yield* call;
      yield* TestClock.adjust("29 seconds");
      yield* call;
      expect(calls).toBe(1);
      yield* TestClock.adjust("2 seconds");
      yield* call;
      expect(calls, "re-read once the expiry less a minute has passed").toBe(2);
      expiration = undefined;
      yield* TestClock.adjust("1 hour");
      yield* call;
      expect(calls).toBe(3);
      yield* TestClock.adjust("299 seconds");
      yield* call;
      expect(calls).toBe(3);
      yield* TestClock.adjust("2 seconds");
      yield* call;
      expect(calls).toBe(4);
    }),
  );

  it.effect("explicit mode never calls the chain", () =>
    Effect.gen(function* () {
      const stub = stubBedrock(answer);
      let calls = 0;
      const layerOf = yield* bedrockModels({
        config: stubConfig(),
        http: stub.layer,
        credentialChain: async () => {
          calls += 1;
          return chainCredentials;
        },
      });
      yield* read(layerOf(bedrockReference.modelId, {}));
      expect(calls).toBe(0);
      expect(stub.requests[0]?.headers.authorization).toMatch(/Credential=stub-access-key\//);
    }),
  );

  it.effect("api-key mode sends Authorization: Bearer <key>, signs nothing and never calls the chain", () =>
    Effect.gen(function* () {
      const apiKey = `stub-bedrock-api-key-${Bun.randomUUIDv7()}`;
      let calls = 0;
      const credentialChain = async () => {
        calls += 1;
        return chainCredentials;
      };
      // Control: explicit mode's request carries the SigV4 headers the assertions below look for.
      const signed = stubBedrock(answer);
      yield* read(
        (yield* bedrockModels({ config: stubConfig("stub-session-token"), http: signed.layer }))(
          bedrockReference.modelId,
          {},
        ),
      );
      const signedHeaders = signed.requests[0]?.headers ?? {};
      for (const name of ["x-amz-date", "x-amz-security-token"]) assert.isTrue(name in signedHeaders, name);
      expect(signedHeaders.authorization).toMatch(/^AWS4-HMAC-SHA256 /);

      const stub = stubBedrock(answer);
      const layerOf = yield* bedrockModels({ config: stubApiKeyConfig(apiKey), http: stub.layer, credentialChain });
      yield* read(layerOf(bedrockReference.modelId, {}));
      expect(stub.requests).toHaveLength(1);
      const headers = stub.requests[0]?.headers ?? {};
      // Compared, never printed: a failure message shows booleans only.
      assert.isTrue(headers.authorization === `Bearer ${apiKey}`, "the request carries the key as a bearer token");
      for (const name of ["x-amz-date", "x-amz-security-token"]) {
        assert.isFalse(name in headers, `no ${name}`);
      }
      assert.notMatch(headers.authorization ?? "", /AWS4-HMAC-SHA256/);
      expect(calls).toBe(0);
    }),
  );

  it.effect("explicit mode signs with SigV4 even when a Bedrock API key is present in its config", () =>
    Effect.gen(function* () {
      const apiKey = `stub-bedrock-api-key-${Bun.randomUUIDv7()}`;
      const stub = stubBedrock(answer);
      const config = { ...stubConfig(), apiKey: stubApiKeyConfig(apiKey).apiKey };
      yield* read((yield* bedrockModels({ config, http: stub.layer }))(bedrockReference.modelId, {}));
      const headers = stub.requests[0]?.headers ?? {};
      expect(headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=stub-access-key\//);
      assert.isFalse((headers.authorization ?? "").includes(apiKey), "the key is never sent in explicit mode");
      assert.isTrue("x-amz-date" in headers);
    }),
  );

  it.effect("no traceparent or b3 leaves under a caller's span; the control without the transform sends both", () =>
    Effect.gen(function* () {
      const stub = stubBedrock(answer);
      const layerOf = yield* bedrockModels({ config: stubConfig(), http: stub.layer });
      yield* read(layerOf(bedrockReference.modelId, {})).pipe(Effect.withSpan("Caller.op"));
      expect(stub.requests[0]?.headers.traceparent).toBeUndefined();
      expect(stub.requests[0]?.headers.b3).toBeUndefined();

      const control = stubBedrock(answer);
      const raw = AmazonBedrockLanguageModel.layer({ model: bedrockReference.modelId }).pipe(
        Layer.provide(
          AmazonBedrockClient.layer({
            region: "us-east-1",
            credentials: Effect.succeed({ accessKeyId: "stub-access-key", secretAccessKey: "stub-secret" }),
          }),
        ),
        Layer.provide(Layer.merge(control.layer, BedrockCryptoLive)),
      );
      yield* read(raw).pipe(Effect.withSpan("Caller.op"));
      expect(control.requests[0]?.headers.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/);
      expect(control.requests[0]?.headers.b3).toBeDefined();
    }),
  );

  it.effect("the registry's entry refuses with ProviderUnavailable when the config does not read", () =>
    Effect.gen(function* () {
      // Explicit mode without both keys dies in BedrockConfig's layer: caught at resolution, nothing reached.
      const error = yield* Effect.flip(
        bedrock.pipe(
          Effect.provide(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: { BEDROCK_CREDENTIALS_MODE: "explicit" } })),
          ),
        ),
      );
      expect(error).toBeInstanceOf(ProviderUnavailable);
      expect(Object.keys(error)).toEqual(["_tag"]);
      // With keys it resolves (the fetch transport is built, never called here).
      const resolved = yield* Effect.exit(
        bedrock.pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: {
                  BEDROCK_CREDENTIALS_MODE: "explicit",
                  AWS_ACCESS_KEY_ID: "stub-access-key",
                  AWS_SECRET_ACCESS_KEY: "stub-secret",
                },
              }),
            ),
          ),
        ),
      );
      expect(Exit.isSuccess(resolved)).toBe(true);
    }),
  );

  it.effect(
    "the registry's entry in api-key mode: ProviderUnavailable without the key or with the key pair beside it",
    () =>
      Effect.gen(function* () {
        const resolve = (env: { readonly [key: string]: string }) =>
          Effect.exit(bedrock.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })))));
        for (const env of [
          { BEDROCK_CREDENTIALS_MODE: "api-key" },
          {
            BEDROCK_CREDENTIALS_MODE: "api-key",
            AWS_BEARER_TOKEN_BEDROCK: "stub-bedrock-api-key",
            AWS_ACCESS_KEY_ID: "stub-access-key",
            AWS_SECRET_ACCESS_KEY: "stub-secret",
          },
        ]) {
          const lines: Array<string> = [];
          const exit = yield* resolve(env).pipe(
            Effect.provide(Logger.layer([Logger.map(Logger.formatLogFmt, (line) => void lines.push(line))])),
          );
          // The refusal names the variables to set or clear, and quotes no value.
          assert.strictEqual(lines.length, 1);
          expect(lines[0]).toContain("Bedrock config refused: BEDROCK_CREDENTIALS_MODE=api-key");
          expect(lines[0]).toContain("AWS_BEARER_TOKEN_BEDROCK");
          for (const value of ["stub-bedrock-api-key", "stub-access-key", "stub-secret"]) {
            expect(lines[0]).not.toContain(value);
          }
          assert.isTrue(Exit.isFailure(exit));
          if (Exit.isFailure(exit)) {
            const error = Cause.squash(exit.cause);
            expect(error).toBeInstanceOf(ProviderUnavailable);
            expect(Object.keys(error as object)).toEqual(["_tag"]);
          }
        }
        // With the key alone it resolves (the fetch transport is built, never called here).
        const resolved = yield* resolve({
          BEDROCK_CREDENTIALS_MODE: "api-key",
          AWS_BEARER_TOKEN_BEDROCK: "stub-bedrock-api-key",
        });
        expect(Exit.isSuccess(resolved)).toBe(true);
      }),
  );
});

describe("the provider codec (REQ-487)", () => {
  const decodeWith = (provider: "bedrock" | "scripted") => {
    const { codec } = providerCodecs[provider](Ruling as unknown as Schema.Codec<unknown, unknown>);
    return Schema.decodeUnknownExit(Schema.fromJsonString(codec), strict);
  };
  const ruling = { outcome: "yes", ruleId: "r1", reason: "Rule r1 covers books.", confidence: 0.9 };

  it("Bedrock: a null optional key is the absent key", () => {
    const exit = decodeWith("bedrock")(JSON.stringify({ ...ruling, precedent: null }));
    assert.isTrue(Exit.isSuccess(exit));
    if (Exit.isSuccess(exit)) {
      expect(exit.value).toEqual(ruling);
      expect(Object.hasOwn(exit.value as object, "precedent")).toBe(false);
    }
  });

  it("Bedrock: an excess key and a value the Schema refuses are refused under strict", () => {
    expect(Exit.isFailure(decodeWith("bedrock")(JSON.stringify({ ...ruling, precedent: null, extra: 1 })))).toBe(true);
    expect(
      Exit.isFailure(decodeWith("bedrock")(JSON.stringify({ ...ruling, precedent: null, outcome: "maybe" }))),
    ).toBe(true);
  });

  it("story 57: Bedrock's codec takes a precedent, a broken one (empty ruling) included; an extra key is refused", () => {
    const full = decodeWith("bedrock")(JSON.stringify({ ...ruling, precedent: { policyRef: "r1", ruling: "Yes." } }));
    assert.isTrue(Exit.isSuccess(full));
    if (Exit.isSuccess(full)) expect(full.value).toEqual({ ...ruling, precedent: { policyRef: "r1", ruling: "Yes." } });
    // The decision stands with a broken ruling; the walk's `propose-precedent` step drops it (REQ-213).
    const broken = decodeWith("bedrock")(JSON.stringify({ ...ruling, precedent: { policyRef: "r1", ruling: "" } }));
    assert.isTrue(Exit.isSuccess(broken));
    const extra = { ...ruling, precedent: { policyRef: "r1", ruling: "Yes.", note: "x" } };
    expect(Exit.isFailure(decodeWith("bedrock")(JSON.stringify(extra)))).toBe(true);
  });

  it("the bare Schema (the scripted codec) refuses Bedrock's null: why the codec follows the provider", () => {
    expect(Exit.isFailure(decodeWith("scripted")(JSON.stringify({ ...ruling, precedent: null })))).toBe(true);
    expect(Exit.isSuccess(decodeWith("scripted")(JSON.stringify(ruling)))).toBe(true);
  });
});

describe("the daily cap's pure parts (REQ-147)", () => {
  it("utcDayOf: the UTC day of an instant, [start, end)", () => {
    const [start, end] = utcDayOf(DateTime.makeUnsafe("2026-12-13T23:59:59.999Z"));
    expect(start.toISOString()).toBe("2026-12-13T00:00:00.000Z");
    expect(end.toISOString()).toBe("2026-12-14T00:00:00.000Z");
    const [midnight] = utcDayOf(DateTime.makeUnsafe("2026-12-14T00:00:00.000Z"));
    expect(midnight.toISOString()).toBe("2026-12-14T00:00:00.000Z");
    expect(utcDayOf(DateTime.makeUnsafe(0))[0].getTime()).toBe(0);
  });

  it("reachedCap: at a spend equal to the cap (Q2)", () => {
    expect(reachedCap(19_990_000, 20_000_000)).toBe(false);
    expect(reachedCap(20_000_000, 20_000_000)).toBe(true);
    expect(reachedCap(20_000_001, 20_000_000)).toBe(true);
  });
});

describe("the output cap at the stub test's price", () => {
  it("the default run budget of 50,000 micro-USD buys 3,333 output tokens at 15 USD per million", () => {
    expect(outputCapOf(50_000, bedrockReference, pricesOf(bedrockReference))).toBe(3_333);
  });
});
