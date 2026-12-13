/**
 * The OpenCode Go provider over the in-process stub (story 63, REQ-233): the wire shape of one call, the session
 * header per run, the registry entry without a key, and the codec table. The real `@effect/ai-openai-compat` provider
 * runs over `openCodeGoStub.ts` with the placeholder key `stub-opencode-key`: no request leaves the process.
 */
import { OpenAiClient, OpenAiLanguageModel } from "@effect/ai-openai-compat";
import { assert, describe, expect, it } from "@effect/vitest";
import { strict } from "@kernel/domain/decode";
import { ProviderUnavailable } from "@kernel/kernel/gateway/errors";
import { providerCodecs } from "@kernel/kernel/gateway/providers";
import { openCodeGo, USER_AGENT } from "@kernel/kernel/gateway/providers/openCodeGo";
import { stubPack } from "@kernel/test-utils/stubPack";
import { ConfigProvider, Effect, Exit, Layer, Redacted, Schema, SchemaAST } from "effect";
import type { DecisionModel } from "effect/ai";
import { LanguageModel } from "effect/ai";
import { toCodecOpenAI } from "effect/ai/OpenAiStructuredOutput";
import pkg from "../../package.json" with { type: "json" };
import { sha256Hex } from "./bedrockSupport.js";
import { syntheticPng } from "./fixtures/syntheticPng.js";
import {
  chatBodyOf,
  goTeacher,
  imageUrlsOf,
  objectCompletion,
  openCodeGoOver,
  STUB_BASE_URL,
  STUB_KEY,
  stubOpenCodeGo,
} from "./openCodeGoStub.js";

const Reading = stubPack.schemas.extraction.proposal;
const Ruling = stubPack.schemas.decision.proposal;

/** One `generateObject` of the stub reading with an image file part, under the given limits. */
const readImage = (layer: Layer.Layer<LanguageModel.LanguageModel | DecisionModel.DecisionModel>, bytes: Uint8Array) =>
  Effect.exit(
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
    }).pipe(Effect.provide(layer)),
  );

describe("the OpenCode Go provider over the stub", () => {
  it.effect(
    "REQ-233: one POST to <base>/chat/completions with the key, the headers, the strict schema and the image",
    () =>
      Effect.gen(function* () {
        const bytes = syntheticPng(11);
        const stub = stubOpenCodeGo(() =>
          objectCompletion({ topic: "books", size: 3 }, { prompt: 1_234, completion: 567 }),
        );
        const layer = openCodeGoOver(stub)(goTeacher.modelId, { outputCap: 3_333, session: "run-one" });
        const exit = yield* readImage(layer, bytes).pipe(Effect.withSpan("Caller.op"));
        assert.isTrue(Exit.isSuccess(exit));
        if (Exit.isSuccess(exit)) assert.deepStrictEqual(exit.value.value, { topic: "books", size: 3 });

        assert.strictEqual(stub.requests.length, 1);
        const [request] = stub.requests;
        if (request === undefined) return;
        assert.strictEqual(request.method, "POST");
        assert.strictEqual(request.url, `${STUB_BASE_URL}/chat/completions`);
        assert.strictEqual(request.headers.authorization, `Bearer ${STUB_KEY}`);
        assert.strictEqual(request.headers["x-opencode-session"], "run-one");
        assert.strictEqual(request.headers["user-agent"], `agent-kernel/${pkg.version}`);
        assert.strictEqual(USER_AGENT, `agent-kernel/${pkg.version}`);
        // No trace header leaves, even under a caller's span.
        assert.isUndefined(request.headers.traceparent);
        assert.isUndefined(request.headers.b3);

        const body = chatBodyOf(request);
        assert.strictEqual(body.model, "test-teacher-model");
        assert.strictEqual(body.max_tokens, 3_333);
        assert.isUndefined(body.tools);
        assert.strictEqual(body.response_format?.type, "json_schema");
        assert.strictEqual(body.response_format?.json_schema?.name, SchemaAST.resolveIdentifier(Reading.ast));
        assert.strictEqual(body.response_format?.json_schema?.name, "StubReading");
        assert.isTrue(body.response_format?.json_schema?.strict);
        // The image is a base64 data URL of the stored bytes, never a fetchable URL.
        const urls = imageUrlsOf(request);
        assert.strictEqual(urls.length, 1);
        const url = urls[0] ?? "";
        assert.match(url, /^data:image\/png;base64,/);
        const decoded = new Uint8Array(Buffer.from(url.slice("data:image/png;base64,".length), "base64"));
        assert.strictEqual(sha256Hex(decoded), sha256Hex(bytes));
        assert.notInclude(JSON.stringify({ ...body, messages: [] }), "http");
      }),
  );

  it.effect("the control: the raw client without the transform sends a traceparent and no session", () =>
    Effect.gen(function* () {
      const stub = stubOpenCodeGo(() => objectCompletion({ topic: "books", size: 3 }));
      const raw = OpenAiLanguageModel.layer({ model: goTeacher.modelId }).pipe(
        Layer.provide(OpenAiClient.layer({ apiUrl: STUB_BASE_URL, apiKey: Redacted.make(STUB_KEY) })),
        Layer.provide(stub.layer),
      );
      yield* Effect.exit(
        LanguageModel.generateObject({ prompt: "Read.", schema: Reading }).pipe(Effect.provide(raw)),
      ).pipe(Effect.withSpan("Caller.op"));
      expect(stub.requests[0]?.headers.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/);
      expect(stub.requests[0]?.headers["x-opencode-session"]).toBeUndefined();
    }),
  );

  it.effect("REQ-233: the session header is the call's session, one per run; no cap sends no max_tokens", () =>
    Effect.gen(function* () {
      const stub = stubOpenCodeGo(() => objectCompletion({ topic: "books", size: 3 }));
      const models = openCodeGoOver(stub);
      for (const session of ["run-a", "run-a", "run-b"]) {
        yield* Effect.exit(
          LanguageModel.generateObject({ prompt: "Read.", schema: Reading }).pipe(
            Effect.provide(models(goTeacher.modelId, { session })),
          ),
        );
      }
      assert.deepStrictEqual(
        stub.requests.map((request) => request.headers["x-opencode-session"]),
        ["run-a", "run-a", "run-b"],
      );
      assert.isUndefined(chatBodyOf(stub.requests[0] as never).max_tokens);
      // A call with no session sends no session header.
      yield* Effect.exit(
        LanguageModel.generateObject({ prompt: "Read.", schema: Reading }).pipe(
          Effect.provide(models(goTeacher.modelId, {})),
        ),
      );
      assert.isUndefined(stub.requests[3]?.headers["x-opencode-session"]);
    }),
  );

  it.effect("REQ-233: the registry's entry is ProviderUnavailable without a key, and resolves with one", () =>
    Effect.gen(function* () {
      const resolve = (env: { readonly [key: string]: string }) =>
        Effect.exit(openCodeGo.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })))));
      const none = yield* resolve({});
      assert.isTrue(Exit.isFailure(none));
      if (Exit.isFailure(none)) {
        const error = yield* Effect.flip(Effect.failCause(none.cause));
        expect(error).toBeInstanceOf(ProviderUnavailable);
        expect(Object.keys(error)).toEqual(["_tag"]);
      }
      // With a key it resolves (the fetch transport is built, never called here).
      assert.isTrue(Exit.isSuccess(yield* resolve({ OPENCODE_GO_API_KEY: STUB_KEY })));
    }),
  );
});

describe("the codec table", () => {
  it("names toCodecOpenAI for opencode-go, the codec the binding decodes with", () => {
    assert.strictEqual(providerCodecs["opencode-go"], toCodecOpenAI);
  });

  it("the codec reads null for an optional key as the absent key, and refuses an excess key", () => {
    const { codec } = providerCodecs["opencode-go"](Ruling as Schema.Codec<unknown, unknown>);
    const decode = Schema.decodeUnknownExit(Schema.fromJsonString(codec), strict);
    const ruling = { outcome: "yes", ruleId: "r1", reason: "Rule r1 covers books.", confidence: 0.9 };
    const withNull = decode(JSON.stringify({ ...ruling, precedent: null }));
    assert.isTrue(Exit.isSuccess(withNull));
    if (Exit.isSuccess(withNull)) assert.isFalse("precedent" in (withNull.value as object));
    assert.isTrue(Exit.isFailure(decode(JSON.stringify({ ...ruling, precedent: null, extra: 1 }))));
  });
});
