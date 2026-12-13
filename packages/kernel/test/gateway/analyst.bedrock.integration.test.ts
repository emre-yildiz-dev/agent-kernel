/**
 * The analyst's two runs through the real Bedrock binding over the in-process stub (story 69 fix). No request leaves
 * the process.
 *
 * - Planning, over Bedrock's counted limits, goes out with no native schema, its JSON schema as text
 *   (`bedrockWire.ts`); the answer decodes as before, one surrounding code fence removed; anything else is
 *   MalformedOutput. Interpreting goes out native, exactly as the codec builds it.
 * - A provider refusal (a 400 `ValidationException` with a planted message) ends the run `CallFailed` and is logged once
 *   at WARN with tags and numbers only: provider, step, purpose, failure literal, reason tag, HTTP status and the
 *   error type. The planted message is in no log line, no event and no span (AD-18, REQ-353).
 */
import { assert, expect, layer } from "@effect/vitest";
import type { BedrockConfigShape } from "@kernel/config/BedrockConfig";
import { Db } from "@kernel/db/Db";
import { events } from "@kernel/db/schema/record";
import { JobId } from "@kernel/domain/ids";
import { Interpretation } from "@kernel/domain/proposals";
import { PlannedQuery } from "@kernel/domain/query";
import { WorkingDay } from "@kernel/domain/vocabulary";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Gateway, gatewayOf } from "@kernel/kernel/gateway/Gateway";
import { PriceLists } from "@kernel/kernel/gateway/priceList";
import { SCHEMA_SENTENCE, textSchemaOf } from "@kernel/kernel/gateway/providers/bedrockWire";
import { packLayer } from "@kernel/kernel/pack";
import { Record } from "@kernel/kernel/record/Record";
import { Settings } from "@kernel/kernel/settings/Settings";
import { everythingTheExporterShips, recordingTracing } from "@kernel/observability/spans/spanRecorder";
import {
  type BedrockStub,
  converseResponse,
  errorResponse,
  objectAnswer,
  stubBedrock,
} from "@kernel/test-utils/bedrockStub";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { stubModels, stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { asc, eq } from "drizzle-orm";
import { Effect, Layer, Logger } from "effect";
import { toCodecAnthropic } from "effect/ai/AnthropicStructuredOutput";
import { analystBundle, interpretingRun, planningRun, textFormatSchemaOf } from "./analystProbeSupport.js";
import { bedrockOver, bedrockReference, converseOf, pricesOf, stubApiKeyConfig } from "./bedrockSupport.js";

const PLANTED = "PLANTED-bedrock-refusal-6e41b2";

/** The gateway in live mode, the analyst on Bedrock over `stub`. */
const gatewayEnv = (stub: BedrockStub, config?: BedrockConfigShape) => {
  const base = Layer.mergeAll(Calendar.fixed(WorkingDay.make(3)), packLayer(stubPack));
  const services = Layer.mergeAll(
    Record.layer,
    Settings.fixed({
      bundle: analystBundle(),
      policy: stubPolicyVersion,
      models: { ...stubModels, analyst: bedrockReference },
    }),
    PriceLists.fixed(pricesOf(bedrockReference)),
  ).pipe(Layer.provideMerge(base));
  return Gateway.layer({ mode: "live", providers: bedrockOver(stub, config) }).pipe(Layer.provideMerge(services));
};

/** A logger that renders each line as logfmt into `lines`. */
const capturingLogs = () => {
  const lines: Array<string> = [];
  return { lines, layer: Logger.layer([Logger.map(Logger.formatLogFmt, (line) => void lines.push(line))]) };
};

const payloadsOfJob = (jobId: JobId) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const rows = yield* db.select().from(events).where(eq(events.jobId, jobId)).orderBy(asc(events.position));
    return rows.map((row) => row.payload as { readonly _tag: string });
  });

layer(freshDatabaseLayer("gateway_analyst_bedrock"))("the analyst on Bedrock, over the stub", (it) => {
  it.effect(
    "planning goes out as text (no native schema) and decodes as before; interpreting goes out native, unchanged",
    () => {
      const stub = stubBedrock((_request, index) =>
        index === 0
          ? objectAnswer({ _tag: "jobs", filters: {}, aggregate: { _tag: "Count" }, rowCap: 500 })
          : index === 1
            ? converseResponse([
                {
                  text: '```json\n{"_tag":"jobs","filters":{"fromDay":3,"toDay":7,"level":"student"},"rowCap":50}\n```',
                },
              ])
            : objectAnswer({ text: "Two receipts were processed [row-1] [row-2].", citedRowIds: ["row-1", "row-2"] }),
      );
      return Effect.gen(function* () {
        const gateway = yield* gatewayOf<typeof stubPack>();
        const first = yield* gateway.run(planningRun(JobId.make(Bun.randomUUIDv7()), 500_000));
        const second = yield* gateway.run(planningRun(JobId.make(Bun.randomUUIDv7()), 500_000));
        const interpreting = yield* gateway.run(interpretingRun(JobId.make(Bun.randomUUIDv7()), 500_000));
        assert.strictEqual(stub.requests.length, 3);

        const planningBody = stub.requests[0] === undefined ? undefined : converseOf(stub.requests[0]);
        assert.isUndefined(planningBody?.outputConfig, "no native output schema");
        const system = (planningBody as { system?: ReadonlyArray<{ text?: string }> } | undefined)?.system ?? [];
        assert.strictEqual(
          system[system.length - 1]?.text,
          `${SCHEMA_SENTENCE}\n${textSchemaOf(JSON.stringify(toCodecAnthropic(PlannedQuery).jsonSchema))}`,
        );
        console.log(
          `analyst stub planning ${JSON.stringify({ ending: first.ending._tag, systemBlocks: system.length })}`,
        );

        assert.deepStrictEqual(first.ending._tag === "Proposed" ? first.ending.proposal : undefined, {
          _tag: "jobs",
          filters: {},
          aggregate: { _tag: "Count" },
          rowCap: 500,
        });
        // One code fence around the whole answer is removed.
        assert.deepStrictEqual(second.ending._tag === "Proposed" ? (second.ending.proposal as unknown) : undefined, {
          _tag: "jobs",
          filters: { fromDay: 3, toDay: 7, level: "student" },
          rowCap: 50,
        });

        // Interpreting goes out native, exactly as the binding's codec builds it.
        const interpretingSchema = stub.requests[2] === undefined ? undefined : textFormatSchemaOf(stub.requests[2]);
        assert.strictEqual(interpretingSchema, JSON.stringify(toCodecAnthropic(Interpretation).jsonSchema));
        assert.strictEqual(interpreting.ending._tag, "Proposed");
      }).pipe(Effect.provide(gatewayEnv(stub)));
    },
  );

  it.effect("an answer that is not one JSON object is MalformedOutput, recorded as today, with no retry", () => {
    const jobId = JobId.make(Bun.randomUUIDv7());
    const stub = stubBedrock(() =>
      converseResponse([{ text: 'Here is the query: {"_tag":"jobs","filters":{},"rowCap":5}' }]),
    );
    return Effect.gen(function* () {
      const gateway = yield* gatewayOf<typeof stubPack>();
      const result = yield* gateway.run(planningRun(jobId, 500_000));
      assert.deepStrictEqual(result.ending, { _tag: "MalformedOutput" });
      assert.strictEqual(stub.requests.length, 1, "no retry");
      const stored = yield* payloadsOfJob(jobId);
      assert.deepStrictEqual(
        stored.map((e) => e._tag),
        ["RunStarted", "ModelCallStarted", "ModelCallMetered", "RunEnded"],
      );
    }).pipe(Effect.provide(gatewayEnv(stub)));
  });

  it.effect("in api-key mode (no SigV4 signing) the text form and the unfencing hold too", () => {
    const stub = stubBedrock(() => converseResponse([{ text: '```json\n{"_tag":"NoQuery"}\n```' }]));
    return Effect.gen(function* () {
      const gateway = yield* gatewayOf<typeof stubPack>();
      const result = yield* gateway.run(planningRun(JobId.make(Bun.randomUUIDv7()), 500_000));
      assert.strictEqual(stub.requests[0]?.headers.authorization, "Bearer stub-bedrock-api-key-s69");
      assert.isUndefined(stub.requests[0] === undefined ? undefined : converseOf(stub.requests[0]).outputConfig);
      assert.deepStrictEqual(result.ending._tag === "Proposed" ? result.ending.proposal : undefined, {
        _tag: "NoQuery",
      });
    }).pipe(Effect.provide(gatewayEnv(stub, stubApiKeyConfig("stub-bedrock-api-key-s69"))));
  });

  it.effect("a provider refusal is one WARN with status and type, and its message is nowhere", () => {
    const jobId = JobId.make(Bun.randomUUIDv7());
    const stub = stubBedrock(() => errorResponse(400, `The output schema is not supported ${PLANTED}`));
    const logs = capturingLogs();
    const tracing = recordingTracing(true);
    return Effect.gen(function* () {
      const gateway = yield* gatewayOf<typeof stubPack>();
      const result = yield* gateway.run(planningRun(jobId, 500_000));
      assert.deepStrictEqual(result.ending, { _tag: "CallFailed" });

      const warns = logs.lines.filter((line) => line.includes("model call failed"));
      assert.strictEqual(warns.length, 1);
      const warn = warns[0] ?? "";
      for (const field of [
        "level=WARN",
        "kernel.provider=bedrock",
        "kernel.step=plan",
        "kernel.purpose=question",
        "kernel.failure=provider",
        "kernel.failure.reason=InvalidRequestError",
        "http.status=400",
        "kernel.provider.error_type=ValidationException",
      ]) {
        expect(warn).toContain(field);
      }

      const stored = yield* payloadsOfJob(jobId);
      assert.deepStrictEqual(
        stored.map((e) => e._tag),
        ["RunStarted", "ModelCallStarted", "ModelCallFailed", "RunEnded"],
      );
      const spans = tracing.exported();
      assert.isTrue(spans.some((span) => span.name === "gateway.call"));
      for (const sink of [
        logs.lines.join("\n"),
        JSON.stringify(stored),
        spans.map(everythingTheExporterShips).join("\n"),
        JSON.stringify(result),
      ]) {
        expect(sink).not.toContain(PLANTED);
        expect(sink).not.toContain("not supported");
      }
    }).pipe(Effect.provide(Layer.mergeAll(gatewayEnv(stub), logs.layer, tracing.layer)));
  });
});
