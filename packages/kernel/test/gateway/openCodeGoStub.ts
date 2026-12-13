/**
 * A stand-in for OpenCode Go's chat-completions endpoint (story 63), so a test drives the REAL
 * `@effect/ai-openai-compat` provider (request building, response decoding, error mapping) with no network. Every
 * request is answered in process by `respond`; nothing reaches `FetchHttpClient`.
 *
 * Built on `HttpClient.make`, the constructor every real transport goes through, so `requests` holds each request as it
 * would have gone on the wire, with whatever headers trace propagation added.
 *
 * No key is real: the tests use the literal placeholder `stub-opencode-key`. Model ids live in tests only (INV-10).
 */
import type { ModelReference } from "@kernel/domain/vocabulary";
import type { ProviderOverrides } from "@kernel/kernel/gateway/providers";
import { openCodeGoModels } from "@kernel/kernel/gateway/providers/openCodeGo";
import { Effect, Layer, Redacted } from "effect";
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/http";

export const STUB_KEY = "stub-opencode-key";
export const STUB_BASE_URL = "https://opencode.invalid/zen/go/v1";

/** The teacher's reference on OpenCode Go, for the tests. */
export const goTeacher: ModelReference = { provider: "opencode-go", modelId: "test-teacher-model" };

export interface OpenCodeGoStub {
  /** Every request the transport received, in order, as it would have gone on the wire. */
  readonly requests: Array<HttpClientRequest.HttpClientRequest>;
  readonly layer: Layer.Layer<HttpClient.HttpClient>;
}

/** `respond` answers the n-th request (0-based) with a web `Response`. */
export const stubOpenCodeGo = (
  respond: (request: HttpClientRequest.HttpClientRequest, index: number) => Response,
): OpenCodeGoStub => {
  const requests: Array<HttpClientRequest.HttpClientRequest> = [];
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      const index = requests.length;
      requests.push(request);
      return HttpClientResponse.fromWeb(request, respond(request, index));
    }),
  );
  return { requests, layer: Layer.succeed(HttpClient.HttpClient, client) };
};

/** The provider layer over the stub, with the placeholder key. */
export const openCodeGoOver = (stub: OpenCodeGoStub) =>
  openCodeGoModels({ baseUrl: STUB_BASE_URL, apiKey: Redacted.make(STUB_KEY), http: stub.layer });

/** The registry override: OpenCode Go's real provider over `stub`. */
export const openCodeGoOverride = (stub: OpenCodeGoStub): ProviderOverrides => ({
  "opencode-go": Effect.succeed(openCodeGoOver(stub)),
});

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A `200` chat completion whose message holds `content` (and `refusal`), with usage `prompt` / `completion`. */
export const chatCompletion = (
  content: string | null,
  usage: { readonly prompt: number; readonly completion: number } = { prompt: 7, completion: 3 },
  refusal?: string,
): Response =>
  json(200, {
    id: "chatcmpl-stub",
    model: goTeacher.modelId,
    created: 1_765_000_000,
    choices: [
      {
        index: 0,
        finish_reason: "stop",
        message: { role: "assistant", content, ...(refusal === undefined ? {} : { refusal }) },
      },
    ],
    usage: {
      prompt_tokens: usage.prompt,
      completion_tokens: usage.completion,
      total_tokens: usage.prompt + usage.completion,
    },
  });

/** A `200` chat completion holding `value` as JSON text. */
export const objectCompletion = (value: unknown, usage?: { readonly prompt: number; readonly completion: number }) =>
  chatCompletion(JSON.stringify(value), usage);

/** An error answer in the OpenAI shape: `{ error: { message, type, code } }`. */
export const errorCompletion = (status: number, message: string, type = "invalid_request_error", code?: string) =>
  json(status, { error: { message, type, ...(code === undefined ? {} : { code }) } });

const textDecoder = new TextDecoder();

/** The chat-completions request body a stub request carried. */
export interface ChatBody {
  readonly model: string;
  readonly max_tokens?: number;
  readonly messages: ReadonlyArray<{
    readonly role: string;
    readonly content: string | ReadonlyArray<{ readonly type: string; readonly [key: string]: unknown }>;
  }>;
  readonly response_format?: {
    readonly type: string;
    readonly json_schema?: { readonly name: string; readonly strict?: boolean; readonly schema: unknown };
  };
  readonly tools?: unknown;
}

export const chatBodyOf = (request: HttpClientRequest.HttpClientRequest): ChatBody => {
  const body = request.body;
  if (body._tag !== "Uint8Array") throw new Error(`unexpected request body: ${body._tag}`);
  return JSON.parse(textDecoder.decode(body.body)) as ChatBody;
};

/** Every image URL of a chat-completions request. */
export const imageUrlsOf = (request: HttpClientRequest.HttpClientRequest): ReadonlyArray<string> =>
  chatBodyOf(request).messages.flatMap((message) =>
    typeof message.content === "string"
      ? []
      : message.content.flatMap((part) =>
          part.type === "image_url" ? [(part.image_url as { readonly url: string }).url] : [],
        ),
  );
