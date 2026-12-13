/**
 * `failureDetailsOf` (story 69 fix): what the gateway's WARN may say of a failed call. Tags and numbers only: the
 * reason's tag, the HTTP status and a type code. Never the description, the message or a sentence of the body.
 */
import { assert, describe, it } from "@effect/vitest";
import { failureDetailsOf } from "@kernel/kernel/gateway/meter";
import { Cause } from "effect";
import { AiError } from "effect/ai";

const PLANTED = "PLANTED-details-text-91c0";

const failed = (reason: AiError.AiErrorReason) =>
  Cause.fail(AiError.make({ module: "Test", method: "generateText", reason }));

const http = (status: number, headers: Record<string, string>, body?: string) => ({
  response: { status, headers },
  ...(body === undefined ? {} : { body }),
});

describe("failureDetailsOf", () => {
  it("a Bedrock refusal: reason, status and the header's type, without its URL part", () => {
    const details = failureDetailsOf(
      failed(
        new AiError.InvalidRequestError({
          description: `ValidationException: ${PLANTED}`,
          http: http(
            400,
            { "X-Amzn-ErrorType": "ValidationException:http://internal.amazon.com/coral/com.amazon.bedrock/" },
            JSON.stringify({ message: PLANTED }),
          ),
        }),
      ),
    );
    assert.deepStrictEqual(details, { reason: "InvalidRequestError", status: 400, errorType: "ValidationException" });
  });

  it("a type code from the body when no header names one; a sentence in its place is dropped", () => {
    assert.deepStrictEqual(
      failureDetailsOf(
        failed(
          new AiError.UnknownError({
            http: http(418, {}, JSON.stringify({ error: { type: "invalid_request_error", message: PLANTED } })),
          }),
        ),
      ),
      { reason: "UnknownError", status: 418, errorType: "invalid_request_error" },
    );
    assert.deepStrictEqual(
      failureDetailsOf(
        failed(new AiError.UnknownError({ http: http(400, {}, JSON.stringify({ type: `bad ${PLANTED}` })) })),
      ),
      { reason: "UnknownError", status: 400 },
    );
  });

  it("no HTTP context: the reason alone; a timeout, a defect and anything else as tags", () => {
    assert.deepStrictEqual(failureDetailsOf(failed(new AiError.InvalidRequestError({ description: PLANTED }))), {
      reason: "InvalidRequestError",
    });
    assert.deepStrictEqual(failureDetailsOf(Cause.fail(new Cause.TimeoutError())), { reason: "Timeout" });
    assert.deepStrictEqual(failureDetailsOf(Cause.die(new Error(PLANTED))), { reason: "Defect" });
    assert.deepStrictEqual(failureDetailsOf(Cause.fail(PLANTED)), { reason: "UnknownError" });
  });
});
