/**
 * THE MODEL SPANS, the third family `redactingSpanProcessor` scrubs (REQ-044).
 *
 * `effect/ai`'s `LanguageModel` opens `LanguageModel.generateText`, `.generateObject` and `.streamText` itself and
 * ends each with the provider's `AiError` before any caller can map it. The Bedrock provider puts the error body's
 * `message` into the reason's `description`, a stream exception's message likewise, and part of a malformed tool
 * input into an `InvalidOutputError`. The span end renders all of it into `status.message`, `exception.message`
 * and `exception.stacktrace`.
 *
 * Every span here is upstream's, ended by Effect's real tracer, and exported through the real `makeSpanProcessor`
 * (`recordingThroughMakeSpanProcessor`). The model is a scripted `LanguageModel.make`, upstream's own test pattern,
 * whose provider hooks fail exactly as the Bedrock provider's mapping fails.
 *
 * | Requirement | Test |
 * |---|---|
 * | the real `makeSpanProcessor`, through a real `LanguageModel` | every test: `exportedThroughTheProcessor` |
 * | `generateText`, `generateObject` (a 400 body) and `streamText` (a 400 body and a stream exception) | "scrubs every model span that ended with provider text" |
 * | on each model span: the value absent, `status.code` ERROR, `exception.type` kept | same, `expectScrubbed` |
 * | a control without the rule in which the same value leaks | "control: without the rule…" |
 * | a census: every span that ended with the value is matched | "census: every span that carried…" |
 * | the rule matches no span outside the model spans | "matches no span outside…" here, and over the corpus in `redactingSpanProcessor.test.ts` |
 *
 * The prefix `DecisionModel.` (the scoring model's two spans) is pinned here by name; its proof on the library's real
 * decision spans is `packages/kernel/test/gateway/decisionSpanRedaction.test.ts`, where the import scan allows the
 * `DecisionModel` value.
 */

import { describe, expect, it } from "@effect/vitest";
import {
  isModelLibrarySpan,
  isRedactedLibrarySpan,
  MODEL_SPAN_ATTRIBUTES,
  MODEL_SPAN_NAME_PREFIXES,
} from "@kernel/observability/spans/redactingSpanProcessor";
import {
  type ExportedSpan,
  everythingTheExporterShips,
  recordingThroughMakeSpanProcessor,
  recordingTracing,
} from "@kernel/observability/spans/spanRecorder";
import { Effect, Layer, Schema, Stream } from "effect";
import { AiError, LanguageModel, type Response } from "effect/ai";

/** A provider's answer carrying a value only the provider could have put there, asserted on BY VALUE. */
const PLANTED = "PLANTED-model-span-7c41e9";
const URL = "https://bedrock-runtime.eu-west-1.amazonaws.com/model/anthropic.claude-3-haiku-20240307-v1%3A0/converse";

/** What `errors.ts`' `mapStatusCodeToReason` builds from a 400 `ValidationException` body. */
const http400 = (method: string) =>
  AiError.make({
    module: "AmazonBedrockClient",
    method,
    reason: new AiError.InvalidRequestError({
      description: `ValidationException: Malformed input request: ${PLANTED} (POST ${URL})`,
      http: { body: JSON.stringify({ message: `Malformed input request: ${PLANTED}` }) },
    }),
  });

/** What `errors.ts`' `mapStreamException` builds from a `validationException` frame. */
const streamException = AiError.make({
  module: "AmazonBedrockClient",
  method: "converseStream",
  reason: new AiError.InvalidRequestError({ description: `validationException: ${PLANTED}` }),
});

/** What `makeStreamResponse` builds from a tool input that is not JSON (`AmazonBedrockLanguageModel.ts`). */
const badToolJson = AiError.make({
  module: "AmazonBedrockLanguageModel",
  method: "makeStreamResponse",
  reason: new AiError.InvalidOutputError({
    description: `Bedrock streamed input for the \`record_fields\` tool that is not valid JSON: {"limit": ${PLANTED}`,
  }),
});

const textStart: Response.StreamPartEncoded = { type: "text-start", id: "t0" };
const textDelta: Response.StreamPartEncoded = { type: "text-delta", id: "t0", delta: "Let me " };

/** A scripted model whose hooks fail as the provider's do. */
const failingModel = (failures: {
  readonly generateText: AiError.AiError;
  readonly streamText: Stream.Stream<Response.StreamPartEncoded, AiError.AiError>;
}) =>
  Layer.effect(
    LanguageModel.LanguageModel,
    LanguageModel.make({
      generateText: () => Effect.fail(failures.generateText),
      streamText: () => failures.streamText,
    }),
  );

const Classification = Schema.Struct({ category: Schema.Literals(["work", "personal"]) });

/** The three upstream operations, each failing the way the Bedrock provider's mapping fails. */
const cases = {
  "generateText, a 400 body": LanguageModel.generateText({ prompt: "hello" }).pipe(
    Effect.provide(failingModel({ generateText: http400("converse"), streamText: Stream.empty })),
  ),
  "generateObject, a 400 body": LanguageModel.generateObject({ prompt: "classify", schema: Classification }).pipe(
    Effect.provide(failingModel({ generateText: http400("converse"), streamText: Stream.empty })),
  ),
  "streamText, a 400 body": Stream.runDrain(LanguageModel.streamText({ prompt: "hello" })).pipe(
    Effect.provide(
      failingModel({ generateText: http400("converse"), streamText: Stream.fail(http400("converseStream")) }),
    ),
  ),
  "streamText, a stream exception after a delta": Stream.runDrain(LanguageModel.streamText({ prompt: "hello" })).pipe(
    Effect.provide(
      failingModel({
        generateText: http400("converse"),
        streamText: Stream.concat(Stream.make(textStart, textDelta), Stream.fail(streamException)),
      }),
    ),
  ),
  "streamText, a tool input that is not JSON": Stream.runDrain(LanguageModel.streamText({ prompt: "hello" })).pipe(
    Effect.provide(
      failingModel({
        generateText: http400("converse"),
        streamText: Stream.concat(Stream.make(textStart, textDelta), Stream.fail(badToolJson)),
      }),
    ),
  ),
} as const;

/** Runs `effect`, its failure expected, through the processor `ObservabilityLive` installs. */
const exportedThroughTheProcessor = async (effect: Effect.Effect<unknown, unknown>) => {
  const recorder = recordingThroughMakeSpanProcessor();
  await Effect.runPromise(Effect.exit(effect).pipe(Effect.provide(recorder.layer)));
  expect(recorder.sampled(), "unsampled: nothing was exported").toBe(0);
  return recorder.exported();
};

/** The control: the same run with no redaction at all. */
const exportedRaw = async (effect: Effect.Effect<unknown, unknown>) => {
  const recorder = recordingTracing(false);
  await Effect.runPromise(Effect.exit(effect).pipe(Effect.provide(recorder.layer)));
  return recorder.exported();
};

/**
 * The span end records the class's `name`, which for an `effect/ai` error is its schema identifier, as for the
 * cluster's `PersistenceError`. A log record labels it `AiError` (`errorTagOf` reads `_tag`).
 */
const AI_ERROR = "effect/ai/AiError/AiError";

const exceptionOf = (span: ExportedSpan) =>
  span.events.find((event) => event.name === "exception")?.attributes ?? ({} as Record<string, unknown>);

const modelSpansOf = (spans: ReadonlyArray<ExportedSpan>) =>
  spans.filter((span) => span.name.startsWith("LanguageModel."));

const expectScrubbed = (span: ExportedSpan, label: string) => {
  expect(everythingTheExporterShips(span), label).not.toContain(PLANTED);
  expect(span.statusCode, `${label}: status.code stays ERROR`).toBe(2);
  expect(exceptionOf(span)["exception.type"], `${label}: exception.type kept`).toBe(AI_ERROR);
  expect(span.statusMessage, `${label}: status message is the type`).toBe(AI_ERROR);
  expect(exceptionOf(span)["exception.message"], label).toBeUndefined();
  expect(exceptionOf(span)["exception.stacktrace"], label).toBeUndefined();
};

describe("the model spans are scrubbed at export", () => {
  it("scrubs every model span that ended with provider text, keeping the status code and the type", async () => {
    for (const [label, effect] of Object.entries(cases)) {
      const spans = await exportedThroughTheProcessor(effect);
      const model = modelSpansOf(spans);
      expect(model.length, `${label}: one model span`).toBe(1);
      expectScrubbed(model[0] as ExportedSpan, label);
      // And nothing else exported carries it either: the whole export, not just the span we looked at.
      expect(spans.map(everythingTheExporterShips).join("\n"), label).not.toContain(PLANTED);
    }
  });

  it("control: without the rule, the same model spans export the planted value", async () => {
    for (const [label, effect] of Object.entries(cases)) {
      const model = modelSpansOf(await exportedRaw(effect));
      expect(model.length, label).toBe(1);
      expect(everythingTheExporterShips(model[0] as ExportedSpan), `${label}: leaks unredacted`).toContain(PLANTED);
    }
  });

  it("census: every span that carried the planted value is matched by the processor's rule", async () => {
    for (const [label, effect] of Object.entries(cases)) {
      const leaking = (await exportedRaw(effect)).filter((span) => everythingTheExporterShips(span).includes(PLANTED));
      expect(leaking.length, `${label}: the census is not vacuous`).toBeGreaterThan(0);
      for (const span of leaking) expect(isRedactedLibrarySpan(span), `${label}: ${span.name}`).toBe(true);
    }
  });

  it("keys on what upstream WRITES: both attributes on every model span the provider was reached from", async () => {
    for (const [label, effect] of Object.entries(cases)) {
      const span = modelSpansOf(await exportedRaw(effect))[0] as ExportedSpan;
      for (const attribute of MODEL_SPAN_ATTRIBUTES) {
        expect(span.attributes[attribute], `${label}: ${attribute}`).toBeDefined();
      }
    }
  });

  /**
   * WHY THE NAME PREFIX IS IN THE RULE AS WELL. `annotateRequestOptions` writes the two attributes first thing in
   * `generateContent` / `streamContent` (`LanguageModel.ts`) — but AFTER `Prompt.make(options.prompt)`, which
   * decodes an iterable of encoded messages synchronously (`Prompt.ts`) and throws on a malformed one, inside the
   * span. That span ends failed with NEITHER attribute; only its
   * upstream-written name identifies it. A caller that passes a built `Prompt.Prompt` cannot reach this path; a
   * caller that passes encoded messages can.
   */
  it("a model span that ends before the attributes are written is matched by its name prefix alone", async () => {
    const malformed = LanguageModel.generateText({
      prompt: [{ role: "user", content: [{ type: "not-a-part", text: PLANTED }] }] as never,
    }).pipe(Effect.provide(failingModel({ generateText: http400("converse"), streamText: Stream.empty })));
    const span = modelSpansOf(await exportedRaw(malformed))[0] as ExportedSpan;
    expect(span.name).toBe("LanguageModel.generateText");
    expect(span.statusCode, "it ended failed").toBe(2);
    // NOT A LEAK PROOF, and pinned so it is not read as one: at 4.2.0 the decode error names the expected part types
    // and the path, never the value (measured: the planted text is absent even RAW). The prefix is there for the
    // window, so that a future upstream whose error rendered the input would be scrubbed too.
    expect(everythingTheExporterShips(span), "raw: nothing planted reaches this span today").not.toContain(PLANTED);
    expect(String(span.statusMessage)).toContain('at [0]["content"][0]');
    for (const attribute of MODEL_SPAN_ATTRIBUTES) expect(span.attributes[attribute], attribute).toBeUndefined();
    expect(isModelLibrarySpan(span), "matched by the prefix").toBe(true);
    expect(MODEL_SPAN_NAME_PREFIXES).toEqual(["LanguageModel.", "DecisionModel."]);
    const scrubbed = modelSpansOf(await exportedThroughTheProcessor(malformed))[0] as ExportedSpan;
    expect(everythingTheExporterShips(scrubbed)).not.toContain(PLANTED);
    expect(scrubbed.statusCode).toBe(2);
  });

  /**
   * The structured-output decode failure is NOT a span leak at 4.2.0, and this pins why the processor is not what
   * keeps it clean: `StructuredOutputError.fromSchemaError` puts the schema issue in `description` — the
   * expected literals and the path, no value — and the model's text in `responseText` (`AiError.ts`),
   * which the span end does not render. The raw failure still HOLDS the text, so any sink that serialises the
   * error itself would leak it; sealing that is the caller's job, not this processor's.
   */
  it("a structured-output decode failure exports no model text, with or without the rule", async () => {
    const refused = LanguageModel.generateObject({ prompt: "classify", schema: Classification }).pipe(
      Effect.provide(
        Layer.effect(
          LanguageModel.LanguageModel,
          LanguageModel.make({
            generateText: () => Effect.succeed([{ type: "text", text: JSON.stringify({ category: PLANTED }) }]),
            streamText: () => Stream.empty,
          }),
        ),
      ),
    );
    const raw = modelSpansOf(await exportedRaw(refused))[0] as ExportedSpan;
    expect(raw.statusCode).toBe(2);
    expect(String(raw.statusMessage)).toContain("Structured output validation failed");
    expect(everythingTheExporterShips(raw)).not.toContain(PLANTED);
    const scrubbed = modelSpansOf(await exportedThroughTheProcessor(refused))[0] as ExportedSpan;
    expect(everythingTheExporterShips(scrubbed)).not.toContain(PLANTED);
    expect(scrubbed.statusMessage).toBe(AI_ERROR);
  });

  it("matches no span outside the model spans in these exports", async () => {
    for (const [label, effect] of Object.entries(cases)) {
      for (const span of await exportedRaw(effect)) {
        const upstream = span.name.startsWith("LanguageModel.") || span.name.startsWith("DecisionModel.");
        expect(isModelLibrarySpan(span), `${label}: ${span.name}`).toBe(upstream);
      }
    }
    // Names the kernel could open around a model call, and shapes that resemble a prefix without being it.
    for (const name of [
      "ModelCall.metered",
      "gateway.call",
      "LanguageModelService.call",
      "languagemodel.x",
      "DecisionModelService.call",
      "decisionmodel.decide",
    ]) {
      expect(isModelLibrarySpan({ name, attributes: {} }), name).toBe(false);
    }
    // The decision spans (`DecisionModel.decide`, `.decideSettled`) carry no attribute: the prefix alone matches.
    // Proven on the library's real decision spans in `packages/kernel/test/gateway/decisionSpanRedaction.test.ts`.
    for (const name of ["DecisionModel.decide", "DecisionModel.decideSettled"]) {
      expect(isModelLibrarySpan({ name, attributes: {} }), name).toBe(true);
    }
  });
});
