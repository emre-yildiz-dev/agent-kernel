/**
 * The gateway's scoring call with tracing on (story 88, REQ-486, INV-18). A unit test: Record is a test-local double
 * that keeps the appended events in memory, with `Settings.fixed`, `PriceLists.fixed`, the stub pack and the
 * capturing provider of `doubles.ts`.
 *
 * `Gateway.score` no longer turns the tracer off around `DecisionModel.decideSettled`: the library's decision span is
 * exported, inside `gateway.call`, and the redacting span processor (its `DecisionModel.` prefix) leaves only the
 * error's type on it. The control runs the same call with no redaction and finds the provider's text on that span.
 */
import { assert, describe, expect, it } from "@effect/vitest";
import { Db, type DbShape } from "@kernel/db/Db";
import { EventId, PriceListVersionId } from "@kernel/domain/ids";
import { WorkingDay } from "@kernel/domain/vocabulary";
import { ATTR_FAILURE_REASON } from "@kernel/durable/seal";
import { ScoringFailed } from "@kernel/kernel/gateway/errors";
import { Gateway, gatewayOf } from "@kernel/kernel/gateway/Gateway";
import { type PriceList, PriceLists } from "@kernel/kernel/gateway/priceList";
import { packLayer } from "@kernel/kernel/pack";
import type { PackEvent, StoredEvent } from "@kernel/kernel/record/projection";
import { Record, type RecordShape } from "@kernel/kernel/record/Record";
import { Settings } from "@kernel/kernel/settings/Settings";
import {
  type ExportedSpan,
  everythingTheExporterShips,
  recordingTracing,
} from "@kernel/observability/spans/spanRecorder";
import { stubBundleVersion, stubModels, stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { DateTime, Effect, Layer, Option, Schema } from "effect";
import { Decision } from "effect/ai";
import { capturingProvider, providerFailure } from "./doubles.js";

const SECRET = "PLANTED-scoring-span-secret-4d1c88";

/** The span end records the class's `name`, the schema identifier of `AiError`. */
const AI_ERROR = "effect/ai/AiError/AiError";

const prices: PriceList = {
  priceListVersionId: PriceListVersionId.make("01937a00-0000-7000-8000-0000000000d1"),
  prices: [],
};

/** A Record double: every append is stored in memory and answered as appended; no image is stored. */
const recordDouble = () => {
  const stored: Array<StoredEvent> = [];
  const shape: RecordShape = {
    append: (input) =>
      Effect.sync(() => {
        const event = input.event as PackEvent;
        const row: StoredEvent = {
          id: EventId.make(Bun.randomUUIDv7()),
          position: stored.length + 1,
          type: event._tag,
          jobId: input.jobId ?? null,
          executionId: input.key?.executionId ?? null,
          stepName: input.key?.stepName ?? null,
          callId: (event as { readonly callId?: string }).callId ?? null,
          workingDay: WorkingDay.make(3),
          recordedAt: DateTime.makeUnsafe(0),
          event,
        };
        stored.push(row);
        return { stored: row, appended: true };
      }),
    // The gateway appends no outcome.
    appendOutcome: () => Effect.die("the tracing test appends no outcome"),
    eventsOfJob: (jobId) => Effect.sync(() => stored.filter((row) => row.jobId === jobId)),
    storeImage: () => Effect.die("the tracing test stores no image"),
    readImage: () => Effect.succeed(Option.none()),
    rebuild: Effect.void,
  };
  return { stored, layer: Layer.succeed(Record, Record.of(shape)) };
};

/**
 * A `Db` the gateway is handed and never reads (story 27): the daily cap's sum runs for non-scripted references only,
 * and this file's reference is scripted. Any use throws, so a read would fail the test as a defect.
 */
const untouchedDb = Layer.succeed(
  Db,
  new Proxy({} as DbShape, {
    get: (_target, property) => {
      throw new Error(`the tracing test's Db is never read (${String(property)})`);
    },
  }),
);

const gatewayEnv = (record: Layer.Layer<Record>) => {
  const failing = capturingProvider({ decide: () => Effect.fail(providerFailure(SECRET)) });
  const services = Layer.mergeAll(
    record,
    Settings.fixed({ bundle: stubBundleVersion, policy: stubPolicyVersion, models: stubModels }),
    PriceLists.fixed(prices),
    packLayer(stubPack),
    untouchedDb,
  );
  return Gateway.layer({ mode: "simulation", scripted: failing.slot }).pipe(Layer.provide(services));
};

const gateway = gatewayOf<typeof stubPack>();

const jobId = "01937a00-0000-7000-8000-0000000000d2";

const scoring = {
  subject: { _tag: "Job" as const, jobId: jobId as never },
  step: "intake",
  purpose: "live" as const,
  definition: Decision.make({
    input: Schema.Struct({ text: Schema.String }),
    decisions: { legible: Decision.probability({ instructions: "Legible" }) },
  }),
  input: () => ({ text: "no image" }),
};

/** Runs one failing scoring call under `tracing`; answers its error and the exported spans. */
const scoreUnder = (tracing: ReturnType<typeof recordingTracing>) => {
  const record = recordDouble();
  return Effect.gen(function* () {
    const g = yield* gateway;
    const error = yield* Effect.flip(g.score(scoring));
    return { error, spans: tracing.exported(), stored: record.stored };
  }).pipe(Effect.provide(Layer.mergeAll(gatewayEnv(record.layer), tracing.layer)));
};

const named = (spans: ReadonlyArray<ExportedSpan>, name: string) => spans.filter((span) => span.name === name);

describe("Gateway.score with tracing on (REQ-486)", () => {
  it.effect("exports DecisionModel.decideSettled inside gateway.call, holding the type only", () =>
    Effect.gen(function* () {
      const { error, spans, stored } = yield* scoreUnder(recordingTracing(true));
      assert.instanceOf(error, ScoringFailed);
      assert.deepStrictEqual(Object.keys(error), ["_tag"]);
      assert.deepStrictEqual(
        stored.map((row) => row.type),
        ["ModelCallStarted", "ModelCallFailed"],
      );

      const call = named(spans, "gateway.call");
      assert.strictEqual(call.length, 1, "one gateway.call span");
      assert.strictEqual(call[0]?.attributes[ATTR_FAILURE_REASON], "AiError");
      assert.isFalse(call[0]?.hasParent, "gateway.call is the root here");

      const decision = named(spans, "DecisionModel.decideSettled");
      assert.strictEqual(decision.length, 1, "the library's decision span is exported");
      const span = decision[0] as ExportedSpan;
      // Its only possible parent: the test opens no span, and gateway.call is the gateway's only span around it.
      assert.isTrue(span.hasParent, "decideSettled runs inside gateway.call");
      assert.isTrue(span.ended);
      assert.strictEqual(span.statusCode, 2, "status.code stays ERROR");
      assert.strictEqual(span.statusMessage, AI_ERROR, "the status message is the type");
      const exception = span.events.find((event) => event.name === "exception")?.attributes ?? {};
      assert.strictEqual(exception["exception.type"], AI_ERROR);
      assert.isUndefined(exception["exception.message"]);
      assert.isUndefined(exception["exception.stacktrace"]);

      for (const exported of spans) expect(everythingTheExporterShips(exported), exported.name).not.toContain(SECRET);
      expect(JSON.stringify(stored.map((row) => row.event))).not.toContain(SECRET);
    }),
  );

  it.effect("control: without the rule, the same decision span carries the provider's text", () =>
    Effect.gen(function* () {
      const { error, spans } = yield* scoreUnder(recordingTracing(false));
      assert.instanceOf(error, ScoringFailed);
      const decision = named(spans, "DecisionModel.decideSettled");
      assert.strictEqual(decision.length, 1);
      expect(everythingTheExporterShips(decision[0] as ExportedSpan)).toContain(SECRET);
      // The gateway's own span is sealed by the gateway, with or without the rule.
      for (const call of named(spans, "gateway.call")) expect(everythingTheExporterShips(call)).not.toContain(SECRET);
    }),
  );
});
