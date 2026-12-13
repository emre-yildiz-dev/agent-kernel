/**
 * OPT-IN live probe of the analyst on Bedrock (story 69 fix). Skipped unless `KERNEL_LIVE_PROBE=1` and Bedrock
 * credentials are set (`BEDROCK_CREDENTIALS_MODE=explicit` with both keys, or `api-key` with `AWS_BEARER_TOKEN_BEDROCK`),
 * read through `@kernel/config`. CI and every run without them report it as skipped.
 *
 * It sends the question workflow's PLANNING run, then separately its INTERPRETING run, through the real gateway in live
 * mode to the model reference `KERNEL_PROBE_MODEL` (default `bedrock:us.anthropic.claude-opus-5-5`), with the
 * operator's catalogue, the receipt pack's default analyst text and the fixed question "How many receipts were
 * processed so far?". The transport is the fetch client, wrapped to keep each request and each failed answer.
 *
 * A second test sends the acceptance questions (condition 4 of the architect's ruling), each twice, and prints each
 * decoded query beside what it must decode to (architecture 1.6.39): (i) four operator questions that name no filter
 * and must plan no kind; (ii) one that names a day range and a level; (iii) two employee questions, one of which must
 * plan NoQuery; (iv) one question per export of the operator's catalogue. A summary line counts MalformedOutput and
 * the decoded queries that carry a kind filter.
 *
 * For each run of the first test it prints: the run's ending, the HTTP status, error type and message of a refused call (the provider's
 * own text, printed to this terminal only: never logged, never stored), the gateway's WARN fields, and the shape of the
 * JSON schema the request sent as `outputConfig.textFormat` (keywords and sizes). It asserts nothing on live answers.
 *
 *   KERNEL_LIVE_PROBE=1 BEDROCK_CREDENTIALS_MODE=api-key AWS_BEARER_TOKEN_BEDROCK=... AWS_REGION=us-east-1 \
 *     nix develop -c bunx --bun vitest run --project=integration --silent=false \
 *     packages/kernel/test/gateway/analyst.live.integration.test.ts
 */
import { assert, layer } from "@effect/vitest";
import { BedrockConfig } from "@kernel/config/BedrockConfig";
import { ConfigCheckFailed } from "@kernel/config/ConfigCheckFailed";
import { strict } from "@kernel/domain/decode";
import { JobId } from "@kernel/domain/ids";
import { PlannedQuery } from "@kernel/domain/query";
import { type ModelReference, Provider, WorkingDay } from "@kernel/domain/vocabulary";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Gateway, gatewayOf } from "@kernel/kernel/gateway/Gateway";
import { PriceLists } from "@kernel/kernel/gateway/priceList";
import { bedrockModels } from "@kernel/kernel/gateway/providers/bedrock";
import { SCHEMA_SENTENCE, unfence } from "@kernel/kernel/gateway/providers/bedrockWire";
import { plannedKindOf } from "@kernel/kernel/outbox/catalogue";
import { packLayer } from "@kernel/kernel/pack";
import { Record, recordOf } from "@kernel/kernel/record/Record";
import { Settings } from "@kernel/kernel/settings/Settings";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { stubModels, stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { Cause, Config, Effect, Exit, Layer, Logger, Option, Schema } from "effect";
import { toCodecAnthropic } from "effect/ai/AnthropicStructuredOutput";
import { FetchHttpClient, type HttpClientRequest } from "effect/http";
import { TestClock } from "effect/testing";
import {
  ACCEPTANCE_QUESTIONS,
  analystBundle,
  interpretingRun,
  keeping,
  planningRun,
  shapeOf,
  textFormatSchemaOf,
} from "./analystProbeSupport.js";
import { priceListVersionId } from "./bedrockSupport.js";

// ── What the environment holds ──────────────────────────────────────

const bedrockConfig = Effect.runSync(
  Effect.option(
    Effect.provide(
      Effect.gen(function* () {
        return yield* BedrockConfig;
      }),
      BedrockConfig.layer,
    ),
  ).pipe(
    Effect.catchDefect((defect) =>
      Effect.sync(() => {
        if (defect instanceof ConfigCheckFailed) console.log(`analyst live probe skipped: ${defect.message}`);
        return Option.none();
      }),
    ),
  ),
);

const credentialsPresent = Option.exists(bedrockConfig, (config) => {
  switch (config.credentialsMode) {
    case "explicit":
      return Option.isSome(config.accessKeyId) && Option.isSome(config.secretAccessKey);
    case "api-key":
      return Option.isSome(config.apiKey);
    case "iam-role":
      return true;
  }
});

const decodeProvider = Schema.decodeUnknownOption(Provider);

/** `<provider>:<model-id>`, split at the first `:`. Model ids live in tests only (INV-10). */
const referenceOf = (text: string): ModelReference | undefined => {
  const at = text.indexOf(":");
  const provider = decodeProvider(at < 0 ? "" : text.slice(0, at));
  const modelId = text.slice(at + 1);
  return Option.isNone(provider) || modelId === "" ? undefined : { provider: provider.value, modelId };
};

/** The opt-in and the model, read through Effect's `Config` (only `packages/config` reads the environment directly). */
const probe = Effect.runSync(
  Effect.gen(function* () {
    return {
      optedIn: yield* Config.String("KERNEL_LIVE_PROBE").pipe(Config.withDefault("")),
      model: yield* Config.String("KERNEL_PROBE_MODEL").pipe(
        Config.withDefault("bedrock:us.anthropic.claude-opus-5-5"),
      ),
    };
  }),
);

const reference = referenceOf(probe.model);

const skip = probe.optedIn !== "1" || !credentialsPresent || reference?.provider !== "bedrock";

/** The analyst's budget, generous: the output cap is then the model's maximum, as for a production question. */
const BUDGET_LIMIT = 2_000_000;

/** The size in bytes of a text-form request's schema: its last system block, after the fixed sentence. */
const textSchemaBytesOf = (request: HttpClientRequest.HttpClientRequest): number | "not text form" => {
  if (request.body._tag !== "Uint8Array") return "not text form";
  const body = JSON.parse(new TextDecoder().decode(request.body.body)) as {
    readonly outputConfig?: unknown;
    readonly system?: ReadonlyArray<{ readonly text?: string }>;
  };
  const last = body.system?.[body.system.length - 1]?.text;
  if (body.outputConfig !== undefined || last === undefined || !last.startsWith(SCHEMA_SENTENCE))
    return "not text form";
  return new TextEncoder().encode(last.slice(SCHEMA_SENTENCE.length + 1)).length;
};

// ── Diagnosing a MalformedOutput ────────────────────────────────────

/** The planned query's decode, as the gateway applies it: the binding's codec, then `strict`. */
const decodePlanned = Schema.decodeUnknownExit(
  Schema.fromJsonString(toCodecAnthropic(PlannedQuery as Schema.Codec<unknown, unknown>).codec),
  strict,
);

/**
 * A Converse answer's text (its text blocks joined, as the binding hands them on) and the first line of the error the
 * gateway's decode gives it, after the layer's one-fence removal. Test code only: production is unchanged.
 */
const diagnoseAnswer = (body: string): { readonly text: string; readonly decodeError: string | undefined } => {
  let text = "";
  try {
    const parsed = JSON.parse(body) as {
      readonly output?: { readonly message?: { readonly content?: ReadonlyArray<{ readonly text?: unknown }> } };
    };
    text = (parsed.output?.message?.content ?? [])
      .flatMap((block) => (typeof block.text === "string" ? [unfence(block.text)] : []))
      .join("");
  } catch {
    return { text: body, decodeError: "the Converse body is not JSON" };
  }
  const exit = decodePlanned(text);
  if (Exit.isSuccess(exit)) return { text, decodeError: undefined };
  const reason = exit.cause.reasons.find(Cause.isFailReason);
  const message =
    reason === undefined ? Cause.pretty(exit.cause) : String((reason.error as Error).message ?? reason.error);
  // The first line, and the path line under it when there is one (`at ["filters"]["kind"]`).
  const [first, second] = message.split("\n");
  return { text, decodeError: second?.trim().startsWith("at ") ? `${first} ${second.trim()}` : first };
};

// ── The gateway in live mode ────────────────────────────────────────

const probeEnv = () => {
  const config = Option.getOrThrow(bedrockConfig);
  const model = reference ?? assert.fail("KERNEL_PROBE_MODEL is not <provider>:<model-id>");
  const transport = keeping(FetchHttpClient.layer);
  const logs: Array<string> = [];
  const base = Layer.mergeAll(Calendar.fixed(WorkingDay.make(3)), packLayer(stubPack));
  const services = Layer.mergeAll(
    Record.layer,
    Settings.fixed({ bundle: analystBundle(), policy: stubPolicyVersion, models: { ...stubModels, analyst: model } }),
    // Nominal prices: only the output cap they lead to matters here (the model's maximum below).
    PriceLists.fixed({
      priceListVersionId,
      prices: [
        { ...model, inputMicroUsdPerMillion: 5_000_000, outputMicroUsdPerMillion: 25_000_000, maxOutputTokens: 32_000 },
      ],
    }),
  ).pipe(Layer.provideMerge(base));
  const gateway = Gateway.layer({
    mode: "live",
    providers: { bedrock: bedrockModels({ config, http: transport.layer }) },
  }).pipe(Layer.provideMerge(services));
  const logger = Logger.layer([Logger.map(Logger.formatLogFmt, (line) => void logs.push(line))]);
  return { kept: transport.kept, logs, layer: Layer.mergeAll(gateway, logger) };
};

layer(freshDatabaseLayer("gateway_analyst_live"), { timeout: 300_000 })("analyst live probe", (it) => {
  const env = skip ? undefined : probeEnv();
  it.effect.skipIf(skip)(
    "planning and interpreting on the live model (skipped without KERNEL_LIVE_PROBE=1 and Bedrock credentials)",
    () =>
      Effect.gen(function* () {
        if (env === undefined) return;
        const gateway = yield* gatewayOf<typeof stubPack>();
        console.log(`analyst live probe model ${JSON.stringify(reference)}`);
        for (const [label, request] of [
          ["planning", planningRun(JobId.make(Bun.randomUUIDv7()), BUDGET_LIMIT)],
          ["interpreting", interpretingRun(JobId.make(Bun.randomUUIDv7()), BUDGET_LIMIT)],
        ] as const) {
          const requestsBefore = env.kept.requests.length;
          const failuresBefore = env.kept.failures.length;
          const logsBefore = env.logs.length;
          const result = yield* TestClock.withLive(gateway.run(request));
          const sent = env.kept.requests.slice(requestsBefore);
          const schema = sent[0] === undefined ? undefined : textFormatSchemaOf(sent[0]);
          console.log(
            `analyst live probe ${label} ${JSON.stringify({
              ending: result.ending._tag,
              requests: sent.length,
              schema: schema === undefined ? "none sent natively" : shapeOf(schema),
              ...(sent[0] === undefined ? {} : { textSchemaBytes: textSchemaBytesOf(sent[0]) }),
            })}`,
          );
          for (const failure of env.kept.failures.slice(failuresBefore)) {
            console.log(`analyst live probe ${label} provider refused ${JSON.stringify(failure)}`);
          }
          for (const line of env.logs.slice(logsBefore).filter((l) => l.includes("model call failed"))) {
            console.log(`analyst live probe ${label} gateway WARN ${line}`);
          }
        }
        // Skipped when `env` is undefined: the test body never runs, so no layer is needed.
      }).pipe(Effect.provide(env === undefined ? (Layer.empty as never) : env.layer)),
    600_000,
  );

  it.effect.skipIf(skip)(
    "acceptance: each question twice, its decoded query printed (skipped without KERNEL_LIVE_PROBE=1 and Bedrock credentials)",
    () =>
      Effect.gen(function* () {
        if (env === undefined) return;
        const gateway = yield* gatewayOf<typeof stubPack>();
        let total = 0;
        let malformed = 0;
        let proposed = 0;
        let withKind = 0;
        for (const question of ACCEPTANCE_QUESTIONS) {
          for (const attempt of [1, 2]) {
            const failuresBefore = env.kept.failures.length;
            const answersBefore = env.kept.answers.length;
            const logsBefore = env.logs.length;
            const jobId = JobId.make(Bun.randomUUIDv7());
            const result = yield* TestClock.withLive(
              gateway.run(planningRun(jobId, BUDGET_LIMIT, { text: question.text, role: question.role })),
            );
            total++;
            if (result.ending._tag === "MalformedOutput") malformed++;
            if (result.ending._tag === "Proposed") proposed++;
            if (
              result.ending._tag === "Proposed" &&
              plannedKindOf(result.ending.proposal as PlannedQuery) !== undefined
            ) {
              withKind++;
            }
            const record = yield* recordOf<typeof stubPack>();
            const failed = (yield* record.eventsOfJob(jobId)).flatMap((s) =>
              s.event._tag === "ModelCallFailed" ? [s.event.failure] : [],
            );
            console.log(
              `analyst live acceptance ${question.label} run ${attempt} ${JSON.stringify({
                role: question.role,
                question: question.text,
                expect: question.expect,
                ending: result.ending._tag,
                decoded: result.ending._tag === "Proposed" ? result.ending.proposal : undefined,
                // The kernel refuses a kind no job holds (architecture 1.6.39): any kind here is printed for the check.
                kind:
                  result.ending._tag === "Proposed" ? plannedKindOf(result.ending.proposal as PlannedQuery) : undefined,
                ...(failed.length === 0 ? {} : { failed }),
              })}`,
            );
            for (const failure of env.kept.failures.slice(failuresBefore)) {
              console.log(
                `analyst live acceptance ${question.label} run ${attempt} provider refused ${JSON.stringify(failure)}`,
              );
            }
            for (const line of env.logs.slice(logsBefore).filter((l) => l.includes("model call failed"))) {
              console.log(`analyst live acceptance ${question.label} run ${attempt} gateway WARN ${line}`);
            }
            // Not Proposed: the model's answer as Bedrock sent it, before the layer removed any code fence.
            if (result.ending._tag !== "Proposed") {
              for (const answer of env.kept.answers.slice(answersBefore)) {
                const { text, decodeError } = diagnoseAnswer(answer);
                console.log(
                  `analyst live acceptance ${question.label} run ${attempt} raw answer text ${JSON.stringify({
                    length: text.length,
                    text: text.slice(0, 1500),
                    decodeError,
                  })}`,
                );
              }
            }
          }
        }
        console.log(
          `analyst live acceptance SUMMARY ${JSON.stringify({ calls: total, malformedOutput: malformed, proposed, other: total - malformed - proposed, withKindFilter: withKind })} (more than 1 malformed in 20 goes to the architect)`,
        );
      }).pipe(Effect.provide(env === undefined ? (Layer.empty as never) : env.layer)),
    900_000,
  );
});
