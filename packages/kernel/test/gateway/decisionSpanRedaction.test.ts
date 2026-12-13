/**
 * THE DECISION SPANS (REQ-485, INV-18): this file proves `packages/observability`'s `DecisionModel.` name prefix
 * (`MODEL_SPAN_NAME_PREFIXES` in `redactingSpanProcessor.ts`) on the library's REAL decision spans, through the real
 * span processor `ObservabilityLive` installs (`makeSpanProcessor`, via `recordingThroughMakeSpanProcessor`).
 *
 * It lives under `packages/kernel/test/gateway/` because the import scan (`scripts/check-imports.ts`) allows the
 * `DecisionModel` value there; the matcher's own unit tests stay in `packages/observability/test`, without it.
 *
 * `DecisionModel.make` opens `DecisionModel.decide` and `DecisionModel.decideSettled` with `Effect.withSpan` and no
 * attribute (`effect/src/ai/DecisionModel.ts`), and ends each with the provider's `AiError` before any caller can
 * map it. The span end renders the error's description into `status.message`, `exception.message` and
 * `exception.stacktrace`.
 *
 * | Requirement | Test |
 * |---|---|
 * | both decision spans, a provider failure carrying a planted value | "scrubs both decision spans…" |
 * | an input that fails to encode (`invalidUserInput`), matched by its prefix | "an input encode failure…" |
 * | a control without the rule, in which the same value leaks | "control: without the rule…" |
 * | a census: every span that carried the value is matched by the rule | "census: every span…" |
 */
import { describe, expect, it } from "@effect/vitest";
import { isModelLibrarySpan, isRedactedLibrarySpan } from "@kernel/observability/spans/redactingSpanProcessor";
import {
  type ExportedSpan,
  everythingTheExporterShips,
  recordingThroughMakeSpanProcessor,
  recordingTracing,
} from "@kernel/observability/spans/spanRecorder";
import { Effect, Layer, Schema } from "effect";
import { Decision, DecisionModel } from "effect/ai";
import { providerFailure } from "./doubles.js";

/** A value only the provider (or the caller's input) could have put there, asserted on BY VALUE. */
const PLANTED = "PLANTED-decision-span-a93f17";

/** The span end records the class's `name`, the schema identifier of `AiError`. */
const AI_ERROR = "effect/ai/AiError/AiError";

/** A scoring model whose provider fails with the planted value in its description. */
const failingModel = Layer.effect(
  DecisionModel.DecisionModel,
  DecisionModel.make({ decide: () => Effect.fail(providerFailure(PLANTED)) }),
);

const Legible = Decision.make({
  input: Schema.Struct({ text: Schema.String }),
  decisions: { legible: Decision.probability({ instructions: "Legible" }) },
});

/**
 * An input the definition refuses to encode, with a check whose message quotes the value it was handed. (A built-in
 * check names the expected value and the path only, never the value: measured at 4.2.0. A caller's own check may
 * quote it, and `invalidUserInput` puts that message in the span's error.)
 */
const Strict = Decision.make({
  input: Schema.Struct({
    text: Schema.String.check(Schema.makeFilter((text) => text === "ok" || `refused text: ${text}`)),
  }),
  decisions: { legible: Decision.probability({ instructions: "Legible" }) },
});
const unencodable = { text: PLANTED };

const providerCases = {
  "DecisionModel.decide, a provider failure": DecisionModel.decide(Legible, { input: { text: "no image" } }),
  "DecisionModel.decideSettled, a provider failure": DecisionModel.decideSettled(Legible, {
    input: { text: "no image" },
  }),
} as const;

const encodeCases = {
  "DecisionModel.decide, an input that fails to encode": DecisionModel.decide(Strict, { input: unencodable }),
  "DecisionModel.decideSettled, an input that fails to encode": DecisionModel.decideSettled(Strict, {
    input: unencodable,
  }),
} as const;

const allCases = { ...providerCases, ...encodeCases };

/** Runs `effect`, its failure expected, through the processor `ObservabilityLive` installs. */
const exportedThroughTheProcessor = async (effect: Effect.Effect<unknown, unknown, DecisionModel.DecisionModel>) => {
  const recorder = recordingThroughMakeSpanProcessor();
  await Effect.runPromise(Effect.exit(effect).pipe(Effect.provide(Layer.mergeAll(failingModel, recorder.layer))));
  expect(recorder.sampled(), "unsampled: nothing was exported").toBe(0);
  return recorder.exported();
};

/** The control: the same run with no redaction at all. */
const exportedRaw = async (effect: Effect.Effect<unknown, unknown, DecisionModel.DecisionModel>) => {
  const recorder = recordingTracing(false);
  await Effect.runPromise(Effect.exit(effect).pipe(Effect.provide(Layer.mergeAll(failingModel, recorder.layer))));
  return recorder.exported();
};

const decisionSpansOf = (spans: ReadonlyArray<ExportedSpan>) =>
  spans.filter((span) => span.name.startsWith("DecisionModel."));

const exceptionOf = (span: ExportedSpan) =>
  span.events.find((event) => event.name === "exception")?.attributes ?? ({} as Record<string, unknown>);

const expectScrubbed = (span: ExportedSpan, label: string) => {
  expect(everythingTheExporterShips(span), label).not.toContain(PLANTED);
  expect(span.statusCode, `${label}: status.code stays ERROR`).toBe(2);
  expect(exceptionOf(span)["exception.type"], `${label}: exception.type kept`).toBe(AI_ERROR);
  expect(span.statusMessage, `${label}: status message is the type`).toBe(AI_ERROR);
  expect(exceptionOf(span)["exception.message"], label).toBeUndefined();
  expect(exceptionOf(span)["exception.stacktrace"], label).toBeUndefined();
};

describe("the library's decision spans are scrubbed at export (REQ-485)", () => {
  it("scrubs both decision spans that ended with provider text, keeping the status code and the type", async () => {
    for (const [label, effect] of Object.entries(providerCases)) {
      const spans = await exportedThroughTheProcessor(effect);
      const decision = decisionSpansOf(spans);
      expect(
        decision.map((span) => span.name),
        `${label}: one decision span`,
      ).toEqual([label.split(",")[0]]);
      // Upstream writes no attribute on it: the prefix is the only key.
      expect(Object.keys((decision[0] as ExportedSpan).attributes), label).toEqual([]);
      expectScrubbed(decision[0] as ExportedSpan, label);
      expect(spans.map(everythingTheExporterShips).join("\n"), label).not.toContain(PLANTED);
    }
  });

  it("an input encode failure (invalidUserInput) is matched by its prefix and scrubbed", async () => {
    for (const [label, effect] of Object.entries(encodeCases)) {
      const raw = decisionSpansOf(await exportedRaw(effect));
      expect(raw.length, `${label}: one decision span`).toBe(1);
      expect(raw[0]?.statusCode, `${label}: it ended failed`).toBe(2);
      expect(everythingTheExporterShips(raw[0] as ExportedSpan), `${label}: raw, the input's value leaks`).toContain(
        PLANTED,
      );
      expect(isModelLibrarySpan(raw[0] as ExportedSpan), `${label}: matched by the prefix`).toBe(true);
      const spans = await exportedThroughTheProcessor(effect);
      const decision = decisionSpansOf(spans);
      expect(decision.length, label).toBe(1);
      expectScrubbed(decision[0] as ExportedSpan, label);
      expect(spans.map(everythingTheExporterShips).join("\n"), label).not.toContain(PLANTED);
    }
  });

  it("control: without the rule, the same decision spans export the planted value", async () => {
    for (const [label, effect] of Object.entries(providerCases)) {
      const decision = decisionSpansOf(await exportedRaw(effect));
      expect(decision.length, label).toBe(1);
      expect(everythingTheExporterShips(decision[0] as ExportedSpan), `${label}: leaks unredacted`).toContain(PLANTED);
    }
  });

  it("census: every span that carried the planted value is matched by the processor's rule", async () => {
    for (const [label, effect] of Object.entries(allCases)) {
      const leaking = (await exportedRaw(effect)).filter((span) => everythingTheExporterShips(span).includes(PLANTED));
      expect(leaking.length, `${label}: the census is not vacuous`).toBeGreaterThan(0);
      for (const span of leaking) expect(isRedactedLibrarySpan(span), `${label}: ${span.name}`).toBe(true);
    }
  });
});
