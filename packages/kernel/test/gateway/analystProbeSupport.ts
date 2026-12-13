/**
 * What the analyst's Bedrock probes share (story 69 fix): the two runs the question workflow makes (planning on the
 * operator's catalogue, interpreting on synthetic rows), the bundle with the receipt pack's default analyst text, a
 * transport wrapper that keeps each request and each failed answer, and the shape of the JSON schema a Converse
 * request sends as `outputConfig.textFormat`.
 *
 * The shape is what the binding SENDS (`toCodecAnthropic`'s JSON schema, serialised by `AmazonBedrockLanguageModel`),
 * not the bare proposal Schema: keywords and sizes only, no value of the schema's text.
 */
import { type JobId, QuestionId } from "@kernel/domain/ids";
import type { ModelReference } from "@kernel/domain/vocabulary";
import type { RunRequest } from "@kernel/kernel/gateway/Gateway";
import { catalogueOf } from "@kernel/kernel/outbox/catalogue";
import type { BundleVersion } from "@kernel/kernel/settings/Settings";
import { receiptPack } from "@kernel/test-utils/receiptPack";
import { stubBundleVersion, type stubPack } from "@kernel/test-utils/stubPack";
import { Effect, Layer } from "effect";
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/http";

type Stub = typeof stubPack;

/** The fixed question of the probe. */
export const PROBE_QUESTION = "How many receipts were processed so far?";

/** The stub bundle, with the receipt pack's default analyst text: the text production's bundle carries. */
export const analystBundle = (model?: ModelReference): BundleVersion<Stub> => ({
  ...stubBundleVersion,
  bundle: {
    ...stubBundleVersion.bundle,
    ...(model === undefined ? {} : { model }),
    instructions: { ...stubBundleVersion.bundle.instructions, analyst: receiptPack.defaults.instructions.analyst },
  },
});

const jobSubject = (jobId: JobId) => ({ _tag: "Job" as const, jobId });

/**
 * The plan step's run as `question@1` makes it: teacher level, purpose `question`, the asker's role's catalogue. The
 * question defaults to the probe's fixed one, asked by an operator.
 */
export const planningRun = (
  jobId: JobId,
  budgetLimit: number,
  ask: { readonly text?: string; readonly role?: "operator" | "employee" } = {},
): RunRequest<Stub, "planning"> => {
  const [first, ...rest] = catalogueOf(ask.role ?? "operator");
  if (first === undefined) throw new Error("the catalogue is empty");
  return {
    identity: "planning",
    level: "teacher",
    purpose: "question",
    subject: jobSubject(jobId),
    step: "plan",
    input: {
      _tag: "Planning",
      question: { questionId: QuestionId.make(Bun.randomUUIDv7()), text: ask.text ?? PROBE_QUESTION },
      catalogue: [first, ...rest],
      budgetLimit,
    },
  };
};

/**
 * The live acceptance questions (story 69 fix, condition 4): what each must decode to is printed beside the decoded
 * query; the probe asserts nothing on live answers.
 */
export const ACCEPTANCE_QUESTIONS: ReadonlyArray<{
  readonly label: string;
  readonly role: "operator" | "employee";
  readonly text: string;
  readonly expect: string;
}> = [
  { label: "i-no-filter-1", role: "operator", text: PROBE_QUESTION, expect: "jobs, NO filters (no kind)" },
  {
    label: "i-no-filter-2",
    role: "operator",
    text: "How many receipts we processed so far?",
    expect: "jobs, NO filters (no kind)",
  },
  { label: "i-no-filter-3", role: "operator", text: "How many jobs are there?", expect: "jobs, NO filters (no kind)" },
  {
    label: "i-no-filter-4",
    role: "operator",
    text: "Show me the latest receipts",
    expect: "jobs, NO filters (no kind)",
  },
  {
    label: "ii-days-and-level",
    role: "operator",
    text: "How many jobs did the student level handle from working day 3 to working day 7?",
    expect: "jobs with exactly fromDay 3, toDay 7, level student",
  },
  {
    label: "iii-employee-decided",
    role: "employee",
    text: "How many of my receipts were decided?",
    expect: "NoQuery, or jobs with no filters and Count (the nearest lookup, accepted as a limit)",
  },
  {
    label: "iii-employee-sent",
    role: "employee",
    text: "How many receipts did I send?",
    expect: "jobs, no filters, Count",
  },
  { label: "iv-jobs", role: "operator", text: "List the jobs of kind plain/r1.", expect: "jobs, kind plain/r1" },
  { label: "iv-trace", role: "operator", text: "Show the trace of every job.", expect: "trace" },
  { label: "iv-evals", role: "operator", text: "How many evaluation results are there?", expect: "evals" },
  {
    label: "iv-cost",
    role: "operator",
    text: "What did the model calls of the teacher level cost in total?",
    expect: "cost, level teacher, Sum microUsd",
  },
  {
    label: "iv-energy",
    role: "operator",
    text: "How much was spent on shadow calls?",
    expect: "energy, purpose shadow, Sum microUsd",
  },
  {
    label: "iv-settingsLog",
    role: "operator",
    text: "Which settings were changed since working day 10?",
    expect: "settingsLog, fromDay 10",
  },
  { label: "iv-memory", role: "operator", text: "How many precedents does memory hold?", expect: "memory" },
  { label: "iv-drill", role: "operator", text: "Show the drill results.", expect: "drill" },
];

/** The answer step's run, on two synthetic job rows and the kernel's count of them. */
export const interpretingRun = (jobId: JobId, budgetLimit: number): RunRequest<Stub, "interpreting"> => ({
  identity: "interpreting",
  level: "teacher",
  purpose: "question",
  subject: jobSubject(jobId),
  step: "answer",
  input: {
    _tag: "Interpreting",
    question: { questionId: QuestionId.make(Bun.randomUUIDv7()), text: PROBE_QUESTION },
    rows: [
      { rowId: "row-1", values: { kind: "plain/r1", level: "student", day: 3, status: "decided" } },
      { rowId: "row-2", values: { kind: "plain/r1", level: "teacher", day: 4, status: "decided" } },
    ],
    figures: [{ name: "count", value: { value: 2, label: "counted" } }],
    budgetLimit,
  },
});

// ── The transport wrapper ───────────────────────────────────────────

/** A failed answer as the provider sent it: status, `x-amzn-errortype` and the body's text. */
export interface FailedAnswer {
  readonly status: number;
  readonly errorType: string | undefined;
  readonly body: string;
}

export interface Kept {
  readonly requests: Array<HttpClientRequest.HttpClientRequest>;
  readonly failures: Array<FailedAnswer>;
  /** Every answer of status 200, as the provider sent it (before the Bedrock layer removes any code fence). */
  readonly answers: Array<string>;
}

/**
 * `http` with every request kept, and every answer of status 200 or of 400 and above read, kept and handed on
 * unchanged (a new response of the same status, headers and body), so the binding reads it as it would have.
 */
export const keeping = (
  http: Layer.Layer<HttpClient.HttpClient>,
): { readonly kept: Kept; readonly layer: Layer.Layer<HttpClient.HttpClient> } => {
  const kept: Kept = { requests: [], failures: [], answers: [] };
  const layer = Layer.effect(
    HttpClient.HttpClient,
    Effect.map(Effect.service(HttpClient.HttpClient), (client) =>
      HttpClient.transform(client, (effect, request) =>
        Effect.gen(function* () {
          kept.requests.push(request);
          const response = yield* effect;
          if (response.status < 400 && response.status !== 200) return response;
          const body = yield* Effect.orElseSucceed(response.text, () => "");
          if (response.status === 200) kept.answers.push(body);
          else kept.failures.push({ status: response.status, errorType: response.headers["x-amzn-errortype"], body });
          return HttpClientResponse.fromWeb(
            request,
            new Response(body, { status: response.status, headers: { ...response.headers } }),
          );
        }),
      ),
    ),
  ).pipe(Layer.provide(http));
  return { kept, layer };
};

// ── The schema's shape ──────────────────────────────────────────────

const textDecoder = new TextDecoder();

/** The `outputConfig.textFormat` JSON schema text a Converse request carried, if any. */
export const textFormatSchemaOf = (request: HttpClientRequest.HttpClientRequest): string | undefined => {
  const body = request.body;
  if (body._tag !== "Uint8Array") return undefined;
  const parsed = JSON.parse(textDecoder.decode(body.body)) as {
    readonly outputConfig?: {
      readonly textFormat?: { readonly structure?: { readonly jsonSchema?: { readonly schema?: string } } };
    };
  };
  return parsed.outputConfig?.textFormat?.structure?.jsonSchema?.schema;
};

/** The JSON Schema keywords the probe counts: the ones a native structured-output endpoint may refuse. */
const COUNTED = [
  "anyOf",
  "oneOf",
  "allOf",
  "not",
  "discriminator",
  "const",
  "enum",
  "$ref",
  "$defs",
  "definitions",
  "pattern",
  "format",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "minItems",
  "maxItems",
  "additionalProperties",
  "required",
  "properties",
  "type",
] as const;

export interface SchemaShape {
  readonly bytes: number;
  /** The keys of the schema's root object. */
  readonly rootKeys: ReadonlyArray<string>;
  /** The root's `type`, when it has one. */
  readonly rootType: string | undefined;
  /** The number of branches of a root `anyOf` / `oneOf`. */
  readonly rootBranches: number | undefined;
  /** How often each counted keyword occurs anywhere in the schema (absent ones left out). */
  readonly keywords: { readonly [keyword: string]: number };
  /** Objects that have `properties` but no `additionalProperties: false`. */
  readonly openObjects: number;
}

/** The shape of a JSON schema's text: keywords and sizes, never its values. */
export const shapeOf = (schemaText: string): SchemaShape => {
  const root = JSON.parse(schemaText) as { readonly [key: string]: unknown };
  const keywords: { [keyword: string]: number } = {};
  let openObjects = 0;
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (typeof node !== "object" || node === null) return;
    const object = node as { readonly [key: string]: unknown };
    for (const keyword of COUNTED) if (keyword in object) keywords[keyword] = (keywords[keyword] ?? 0) + 1;
    if ("properties" in object && object.additionalProperties !== false) openObjects++;
    for (const [key, value] of Object.entries(object)) {
      // A `properties` map's keys are field names, not keywords: walk its values only.
      if (key === "properties" && typeof value === "object" && value !== null) {
        for (const child of Object.values(value)) walk(child);
      } else if (key !== "enum" && key !== "const") {
        walk(value);
      }
    }
  };
  walk(root);
  const branches = Array.isArray(root.anyOf)
    ? root.anyOf.length
    : Array.isArray(root.oneOf)
      ? root.oneOf.length
      : undefined;
  return {
    bytes: new TextEncoder().encode(schemaText).length,
    rootKeys: Object.keys(root),
    rootType: typeof root.type === "string" ? root.type : undefined,
    rootBranches: branches,
    keywords,
    openObjects,
  };
};
