/**
 * The meter (story 14, REQ-089, AD-7, AD-9): pure functions from a provider's answer to labelled numbers, and from a
 * provider's failure to the closed failure literal of `ModelCallFailed`. No cost here: `priceList.ts` converts.
 */
import type { ModelCallFailed } from "@kernel/domain/events/runs";
import { NonNegativeInt, TokenCount } from "@kernel/domain/numbers";
import { Cause, Option, Schema } from "effect";
import { AiError } from "effect/ai";

/** The plain totals a provider reports: a finish part's `usage.{input,output}Tokens.total`, or a decision's usage. */
export interface ReportedTotals {
  readonly inputTokens?: number | undefined;
  readonly outputTokens?: number | undefined;
}

/** What `ModelCallMetered` records of a call's usage. */
export interface MeteredUsage {
  readonly inputTokens?: TokenCount;
  readonly outputTokens?: TokenCount;
  /** False when the answer carried no token count: a call without a provider report (AD-7). */
  readonly providerReported: boolean;
}

/** The scripted provider's labelled counts, under `metadata.scripted` (AD-9). */
const ScriptedMetadata = Schema.Struct({
  scripted: Schema.Struct({ inputTokens: TokenCount, outputTokens: TokenCount }),
});
const decodeScripted = Schema.decodeUnknownOption(ScriptedMetadata);
const decodeCount = Schema.decodeUnknownOption(NonNegativeInt);

/** A provider total as a count labelled `reported` from source `provider`; none unless a non-negative integer. */
const reported = (total: number | undefined): TokenCount | undefined =>
  Option.match(decodeCount(total), {
    onNone: () => undefined,
    onSome: (value) => ({ value, label: "reported", source: "provider" }),
  });

/**
 * The usage of one answer. The scripted provider's `metadata.scripted` counts (`estimated`, `scripted`) win; else the
 * provider's totals, labelled `reported`. With neither count, the call is metered as not provider-reported.
 */
export const usageOf = (totals: ReportedTotals, metadata: unknown): MeteredUsage => {
  const scripted = decodeScripted(metadata);
  if (Option.isSome(scripted)) {
    return {
      inputTokens: scripted.value.scripted.inputTokens,
      outputTokens: scripted.value.scripted.outputTokens,
      providerReported: true,
    };
  }
  const input = reported(totals.inputTokens);
  const output = reported(totals.outputTokens);
  return {
    ...(input === undefined ? {} : { inputTokens: input }),
    ...(output === undefined ? {} : { outputTokens: output }),
    providerReported: input !== undefined || output !== undefined,
  };
};

/**
 * A provider failure as `ModelCallFailed.failure`: `transient` for a rate limit, an internal provider error or a
 * dropped connection (a `NetworkError` the library calls retryable: `TransportError` only); `provider` otherwise.
 */
export const failureOf = (error: AiError.AiError): ModelCallFailed["failure"] => {
  const reason = error.reason;
  return reason._tag === "RateLimitError" ||
    reason._tag === "InternalProviderError" ||
    (reason._tag === "NetworkError" && reason.isRetryable)
    ? "transient"
    : "provider";
};

/**
 * The failure literal of a failed call's cause (story 15): `timeout` when the call's `Effect.timeout` fired (never
 * retried), else the first `AiError`'s literal, else `provider`.
 */
export const failureOfCause = (cause: Cause.Cause<unknown>): ModelCallFailed["failure"] => {
  for (const reason of cause.reasons) {
    if (Cause.isFailReason(reason) && Cause.isTimeoutError(reason.error)) return "timeout";
  }
  for (const reason of cause.reasons) {
    if (Cause.isFailReason(reason) && AiError.isAiError(reason.error)) return failureOf(reason.error);
  }
  return "provider";
};

/** Whether a failure says the provider answered with output that did not decode: a malformed answer, not a failure. */
export const isMalformedOutput = (error: AiError.AiError): boolean => {
  const reason = error.reason._tag;
  return reason === "StructuredOutputError" || reason === "InvalidOutputError";
};

/**
 * What a provider failure's WARN may say (AD-18, REQ-353): tags and numbers only. `reason`: the `AiError` reason's tag
 * (else `errorTagOf`-like `UnknownError`/`Timeout`); `status`: the HTTP status of the provider's answer; `errorType`:
 * the provider's error type code, from Bedrock's `x-amzn-errortype` header (the part before `:`) or a type code in the
 * error body (`__type`, `type`, `code`, `error.type`, `error.code`). A type is kept only when it is a short identifier,
 * so no provider sentence passes. Never the message, the description, the body, the headers or the cause.
 */
export interface FailureDetails {
  readonly reason: string;
  readonly status?: number;
  readonly errorType?: string;
}

/** A type code: a short identifier, never a sentence. */
const TYPE_CODE = /^[A-Za-z][A-Za-z0-9_.#-]{0,79}$/;

const typeCodeOf = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  // AWS sends a shape as `Name:http://internal.amazon.com/coral/...`, and the JSON protocol as `ns#Name`.
  const name = value.split(":")[0]?.split("#").pop() ?? "";
  return TYPE_CODE.test(name) ? name : undefined;
};

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/** The type code in an error body, when the body is JSON and holds one. Nothing else of the body is read. */
const bodyTypeOf = (body: string | undefined): string | undefined => {
  if (body === undefined) return undefined;
  const parsed = Option.getOrUndefined(decodeJson(body));
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const top = parsed as { readonly [key: string]: unknown };
  const nested = typeof top.error === "object" && top.error !== null ? (top.error as { [key: string]: unknown }) : {};
  for (const candidate of [top.__type, top.type, top.code, nested.type, nested.code]) {
    const code = typeCodeOf(candidate);
    if (code !== undefined) return code;
  }
  return undefined;
};

/** The header's value, case-insensitively; a redacted value is not read. */
const headerOf = (headers: { readonly [key: string]: unknown }, name: string): string | undefined => {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name && typeof value === "string") return value;
  }
  return undefined;
};

/** The loggable details of a failed call's cause (see {@link FailureDetails}). */
export const failureDetailsOf = (cause: Cause.Cause<unknown>): FailureDetails => {
  for (const reason of cause.reasons) {
    if (Cause.isFailReason(reason) && Cause.isTimeoutError(reason.error)) return { reason: "Timeout" };
  }
  for (const reason of cause.reasons) {
    if (!Cause.isFailReason(reason) || !AiError.isAiError(reason.error)) continue;
    const aiReason = reason.error.reason;
    const http = "http" in aiReason ? (aiReason.http as typeof AiError.HttpContext.Type | undefined) : undefined;
    const status = http?.response?.status;
    const errorType =
      typeCodeOf(http?.response === undefined ? undefined : headerOf(http.response.headers, "x-amzn-errortype")) ??
      bodyTypeOf(http?.body);
    return {
      reason: aiReason._tag,
      ...(status === undefined ? {} : { status }),
      ...(errorType === undefined ? {} : { errorType }),
    };
  }
  return { reason: cause.reasons.some(Cause.isDieReason) ? "Defect" : "UnknownError" };
};
