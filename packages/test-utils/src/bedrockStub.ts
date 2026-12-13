/**
 * A stand-in for the Amazon Bedrock Runtime endpoint (story 27, ported and trimmed from the template's
 * `packages/test-utils/src/bedrockStub.ts`), so a test drives the REAL `@effect/ai-amazon-bedrock` provider (signing,
 * request building, response decoding, error mapping) with no network. Nothing here can reach AWS: every request is
 * answered in process by `respond`. Non-streaming only: the gateway calls `generateObject`, so the event-stream half
 * of the template's stub is not ported.
 *
 * Built on `HttpClient.make`, not `HttpClient.makeWith`: `make` is the constructor every real transport goes through,
 * so `requests` holds each request exactly as it would have gone on the wire, signed, with whatever headers trace
 * propagation added.
 */
import { Effect, Layer } from "effect";
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/http";

export interface BedrockStub {
  /** Every request the transport received, in order, as it would have gone on the wire. */
  readonly requests: Array<HttpClientRequest.HttpClientRequest>;
  /** `HttpClient.HttpClient` for `AmazonBedrockClient`. */
  readonly layer: Layer.Layer<HttpClient.HttpClient>;
}

/** `respond` answers the n-th request (0-based) with a web `Response`. */
export const stubBedrock = (
  respond: (request: HttpClientRequest.HttpClientRequest, index: number) => Response,
): BedrockStub => {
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

const textDecoder = new TextDecoder();

/** The raw bytes of a request's body (`AmazonBedrockClient` sends `HttpBody.jsonUnsafe`, a `Uint8Array` body). */
export const bodyBytesOf = (request: HttpClientRequest.HttpClientRequest): Uint8Array => {
  const body = request.body;
  if (body._tag !== "Uint8Array") throw new Error(`unexpected request body: ${body._tag}`);
  return body.body;
};

/** The JSON body a request carried. */
export const bodyOf = (request: HttpClientRequest.HttpClientRequest): Record<string, unknown> =>
  JSON.parse(textDecoder.decode(bodyBytesOf(request))) as Record<string, unknown>;

/** The token usage a Converse response reports. */
export interface StubUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/** A `200` Converse response whose assistant message holds `content` (Converse content blocks), with `usage`. */
export const converseResponse = (
  content: ReadonlyArray<unknown>,
  usage: StubUsage = { inputTokens: 7, outputTokens: 3 },
  stopReason = "end_turn",
): Response =>
  new Response(
    JSON.stringify({
      output: { message: { role: "assistant", content } },
      stopReason,
      usage: { ...usage, totalTokens: usage.inputTokens + usage.outputTokens },
      metrics: { latencyMs: 42 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );

/**
 * A Converse answer to a native structured-output request (`outputConfig.textFormat`, what the kernel's binding sends):
 * the object arrives as one JSON text block, which the `LanguageModel` layer decodes.
 */
export const objectAnswer = (input: unknown, usage?: StubUsage): Response =>
  converseResponse([{ text: JSON.stringify(input) }], usage, "end_turn");

/**
 * A Bedrock REST error: a flat `{ "message": ... }` body with the exception shape in `x-amzn-errortype`, which the
 * provider maps by status.
 */
export const errorResponse = (status: number, message: string, errorType = "ValidationException"): Response =>
  new Response(JSON.stringify({ message }), {
    status,
    headers: {
      "content-type": "application/json",
      "x-amzn-errortype": `${errorType}:http://internal.amazon.com/coral/com.amazon.bedrock/`,
    },
  });
