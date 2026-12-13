/**
 * The wire form of a structured-output request on Bedrock (story 69 fix, architecture 1.6.36, AD-10 rule 5, option
 * (b) of the ruling, with the architect's four rules). A provider's limits stay in its layer. Domain Schemas, agents,
 * workflows and the bundle's instructions do not change; the record holds the decoded proposal only; the gateway's
 * `strict` decode stays the rule.
 *
 * Bedrock's native structured output refused the analyst's planned query four times (`$defs` beside a root `anyOf`;
 * 39 union-typed parameters; 38 optional parameters; then "The compiled grammar is too large"). So:
 *
 * 1. WHICH SCHEMAS GO AS TEXT: a schema over either of Bedrock's two counted limits, {@link BEDROCK_LIMITS}: more
 *    than 16 union-typed or more than 24 optional parameters, counted on the schema as the domain gives it (see
 *    {@link domainCountsOf}). Every schema within both goes out native, byte for byte as the binding builds it. A
 *    schema within the counts may still be refused for its grammar's size: a loud 400, accepted by the ruling.
 * 2. Nothing else changes a native request: no `$defs` inlining, no stand-ins.
 * 3. A text-form request carries no `outputConfig.textFormat`, and one more system block, after the instructions:
 *    {@link SCHEMA_SENTENCE}, the same for every schema, then the JSON schema the binding generated with each
 *    definition once ({@link textSchemaOf}: structure only, the same schema once its references are resolved).
 * 4. WHAT COUNTS AS AN ANSWER: the whole text, parsed as one JSON object, by the same decode as before (the binding's
 *    codec, then the gateway's `strict` re-decode). One code fence around the whole text is removed first; nothing
 *    else (no searching for braces). Anything else is `MalformedOutput`, recorded as today. No retry is added.
 */
import { Effect, Layer } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

export type Json = null | boolean | number | string | ReadonlyArray<Json> | { readonly [key: string]: Json };
type JsonObject = { readonly [key: string]: Json };

const isObject = (value: Json | undefined): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Bedrock's two counted limits on a native output schema, from its refusals. */
export const BEDROCK_LIMITS = { unions: 16, optional: 24 } as const;

/** The one fixed sentence a text-form request carries before the schema: wire format, the same for every schema. */
export const SCHEMA_SENTENCE =
  "Answer with exactly one JSON object that conforms to the following JSON Schema, and nothing else.";

/** The system block that carries `schemaText`. */
export const schemaBlockOf = (schemaText: string): string => `${SCHEMA_SENTENCE}\n${schemaText}`;

// ── Counting ────────────────────────────────────────────────────────

const isNullSchema = (node: Json): boolean => isObject(node) && node.type === "null" && Object.keys(node).length === 1;

/** The members of an `anyOf`, a member that is itself an `anyOf` (a described union) read as its own members. */
const flatAnyOf = (node: JsonObject): ReadonlyArray<Json> =>
  (node.anyOf as ReadonlyArray<Json>).flatMap((member) =>
    isObject(member) && Array.isArray(member.anyOf) ? flatAnyOf(member) : [member],
  );

/**
 * The union-typed and optional parameters of the schema as the domain gives it, read from the JSON schema the binding
 * builds (`toCodecAnthropic`). That codec sends each optional key of the domain Schema as a required key whose schema
 * gains a `null` member, so here:
 * - an OPTIONAL parameter is a property whose schema has a `null` member (`anyOf` or a `type` array);
 * - a UNION-TYPED parameter is a property whose schema, without that `null` member, is still an `anyOf` of more than
 *   one member or a `type` array of more than one type. A member that is itself an `anyOf` (a union with its own
 *   description) counts as its members.
 *
 * Every property at any depth counts, `$defs` excepted: the binding's `$defs` holds an unreferenced copy of the root.
 */
export const domainCountsOf = (schema: Json): { readonly unions: number; readonly optional: number } => {
  let unions = 0;
  let optional = 0;
  const countProperty = (property: Json): void => {
    if (!isObject(property)) return;
    if (Array.isArray(property.anyOf)) {
      const all = flatAnyOf(property);
      const members = all.filter((member) => !isNullSchema(member));
      if (members.length < all.length) optional++;
      if (members.length > 1) unions++;
    } else if (Array.isArray(property.type)) {
      const types = (property.type as ReadonlyArray<Json>).filter((type) => type !== "null");
      if (types.length < property.type.length) optional++;
      if (types.length > 1) unions++;
    }
  };
  const walk = (node: Json): void => {
    if (Array.isArray(node)) {
      for (const item of node as ReadonlyArray<Json>) walk(item);
      return;
    }
    if (!isObject(node)) return;
    if (isObject(node.properties)) for (const property of Object.values(node.properties)) countProperty(property);
    for (const [key, value] of Object.entries(node)) {
      if (key !== "$defs" && key !== "enum" && key !== "const") walk(value);
    }
  };
  walk(schema);
  return { unions, optional };
};

/** Whether a schema is over either of Bedrock's counted limits, so goes out as text. */
export const goesAsText = (schema: Json): boolean => {
  const counts = domainCountsOf(schema);
  return counts.unions > BEDROCK_LIMITS.unions || counts.optional > BEDROCK_LIMITS.optional;
};

// ── The schema as text ─────────────────────────────────────────────

/** The smallest property schema, in characters of JSON, worth one shared definition. */
const SHARED_MIN_LENGTH = 40;

/**
 * The JSON schema a text-form request carries: the same schema as the binding generated, with each definition once
 * (architecture 1.6.39, step b). Structure only, no wording changes:
 * - The binding's root `$defs` holds an unreferenced copy of the whole root (`toCodecAnthropic` resolves the root's
 *   reference and keeps its definition): that copy is dropped. A definition the schema references is kept.
 * - A property schema that occurs more than once (of at least {@link SHARED_MIN_LENGTH} characters: a filter with its
 *   description, a row cap, an aggregate) becomes one definition in `$defs`, named after the property it was first
 *   seen as, and every occurrence a `$ref` to it.
 *
 * Resolving every `$ref` gives back the binding's root, unchanged (`bedrockWire.test.ts`). The text is sent only in
 * text form; a native request never passes here.
 */
export const textSchemaOf = (schemaText: string): string => {
  const schema = JSON.parse(schemaText) as Json;
  if (!isObject(schema)) return schemaText;
  const { $defs, ...root } = schema;
  const rootText = JSON.stringify(root);
  const kept: { [name: string]: Json } = {};
  if (isObject($defs)) {
    for (const [name, definition] of Object.entries($defs)) {
      if (JSON.stringify(definition) !== rootText && rootText.includes(JSON.stringify(`#/$defs/${name}`))) {
        kept[name] = definition;
      }
    }
  }

  // Every property schema, by its JSON, with the name of the first property it was seen as.
  const seen = new Map<string, { readonly name: string; count: number }>();
  const collect = (node: Json): void => {
    if (Array.isArray(node)) {
      for (const item of node as ReadonlyArray<Json>) collect(item);
      return;
    }
    if (!isObject(node)) return;
    if (isObject(node.properties)) {
      for (const [name, property] of Object.entries(node.properties)) {
        const key = JSON.stringify(property);
        const entry = seen.get(key);
        if (entry === undefined) seen.set(key, { name, count: 1 });
        else entry.count++;
      }
    }
    for (const [key, value] of Object.entries(node)) if (key !== "enum" && key !== "const") collect(value);
  };
  collect(root);

  const shared = new Map<string, string>();
  const names = new Set([...Object.keys(kept), ...Object.keys(isObject($defs) ? $defs : {})]);
  for (const [key, { name, count }] of seen) {
    if (count < 2 || key.length < SHARED_MIN_LENGTH) continue;
    let unique = name;
    for (let i = 2; names.has(unique); i++) unique = `${name}${i}`;
    names.add(unique);
    shared.set(key, unique);
    kept[unique] = JSON.parse(key) as Json;
  }

  const replace = (node: Json, inProperties: boolean): Json => {
    if (inProperties) {
      const name = shared.get(JSON.stringify(node));
      if (name !== undefined) return { $ref: `#/$defs/${name}` };
    }
    if (Array.isArray(node)) return (node as ReadonlyArray<Json>).map((item) => replace(item, false));
    if (!isObject(node)) return node;
    const out: { [key: string]: Json } = {};
    for (const [key, value] of Object.entries(node)) {
      if (key === "properties" && isObject(value)) {
        const properties: { [name: string]: Json } = {};
        for (const [name, property] of Object.entries(value)) properties[name] = replace(property, true);
        out[key] = properties;
      } else {
        out[key] = key === "enum" || key === "const" ? value : replace(value, false);
      }
    }
    return out;
  };
  const replaced = replace(root, false) as JsonObject;
  // A shared definition holds its own repeats as references too.
  const definitions: { [name: string]: Json } = {};
  for (const [name, definition] of Object.entries(kept)) {
    definitions[name] = shared.get(JSON.stringify(definition)) === name ? replace(definition, false) : definition;
  }
  return JSON.stringify(Object.keys(definitions).length === 0 ? replaced : { ...replaced, $defs: definitions });
};

// ── The request ─────────────────────────────────────────────────────

const textDecoder = new TextDecoder();

/** The request bodies the transport sent in text form, by the body's bytes (signing keeps them). */
const textFormBodies = new WeakSet<Uint8Array>();

interface ConverseBody {
  readonly system?: ReadonlyArray<unknown>;
  readonly outputConfig?: {
    readonly textFormat?: { readonly structure?: { readonly jsonSchema?: { readonly schema?: unknown } } };
    readonly [key: string]: unknown;
  };
  readonly [key: string]: unknown;
}

/** Each schema text's decision, so a repeated schema (every extraction) is counted once. */
const decisions = new Map<string, boolean>();

/**
 * A Converse request in text form when its native output schema is over a counted limit: no `outputConfig.textFormat`,
 * and the schema as the last system block. Every other request unchanged (the same object). Runs as the transport's
 * first preprocess, so before signing.
 */
export const encodeRequest = (request: HttpClientRequest.HttpClientRequest): HttpClientRequest.HttpClientRequest => {
  if (request.body._tag !== "Uint8Array") return request;
  const text = textDecoder.decode(request.body.body);
  if (!text.includes('"textFormat"')) return request;
  const body = JSON.parse(text) as ConverseBody;
  const schemaText = body.outputConfig?.textFormat?.structure?.jsonSchema?.schema;
  if (typeof schemaText !== "string") return request;
  let asText = decisions.get(schemaText);
  if (asText === undefined) {
    asText = goesAsText(JSON.parse(schemaText) as Json);
    decisions.set(schemaText, asText);
  }
  if (!asText) return request;
  const { textFormat: _textFormat, ...outputConfig } = body.outputConfig ?? {};
  const { outputConfig: _outputConfig, ...rest } = body;
  const encoded = HttpClientRequest.bodyJsonUnsafe(request, {
    ...rest,
    ...(Object.keys(outputConfig).length === 0 ? {} : { outputConfig }),
    system: [...(body.system ?? []), { text: schemaBlockOf(textSchemaOf(schemaText)) }],
  });
  if (encoded.body._tag === "Uint8Array") textFormBodies.add(encoded.body.body);
  return encoded;
};

// ── The answer ──────────────────────────────────────────────────────

/** One Markdown code fence around the whole text (```json ... ``` or ``` ... ```) removed; any other text as it is. */
export const unfence = (text: string): string => {
  const match = /^\s*```[A-Za-z]*[ \t]*\n([\s\S]*?)\n[ \t]*```\s*$/.exec(text);
  return match?.[1] ?? text;
};

interface ConverseAnswer {
  readonly output?: { readonly message?: { readonly content?: ReadonlyArray<{ readonly text?: unknown }> } };
}

/** A Converse answer with each text block unfenced. */
const unfenceAnswer = (text: string): string => {
  const answer = JSON.parse(text) as ConverseAnswer & { readonly [key: string]: unknown };
  const content = answer.output?.message?.content;
  if (content === undefined) return text;
  const unfenced = content.map((block) =>
    typeof block.text === "string" ? { ...block, text: unfence(block.text) } : block,
  );
  return JSON.stringify({
    ...answer,
    output: { ...answer.output, message: { ...answer.output?.message, content: unfenced } },
  });
};

/**
 * `http` with {@link encodeRequest} as its first preprocess and, for a request it sent in text form, the answer's text
 * unfenced before the binding reads it. Every other request and answer passes through untouched.
 */
export const wireSchemaTransport = (http: Layer.Layer<HttpClient.HttpClient>): Layer.Layer<HttpClient.HttpClient> =>
  Layer.effect(
    HttpClient.HttpClient,
    Effect.map(Effect.service(HttpClient.HttpClient), (client) =>
      HttpClient.transform(HttpClient.mapRequest(client, encodeRequest), (effect, request) => {
        if (request.body._tag !== "Uint8Array" || !textFormBodies.has(request.body.body)) return effect;
        return Effect.flatMap(effect, (response) =>
          response.status !== 200
            ? Effect.succeed(response)
            : Effect.map(response.text, (text) => {
                const headers: { [key: string]: string } = {};
                for (const [key, value] of Object.entries(response.headers)) {
                  if (key.toLowerCase() !== "content-length" && typeof value === "string") headers[key] = value;
                }
                let body = text;
                try {
                  body = unfenceAnswer(text);
                } catch {
                  body = text;
                }
                return HttpClientResponse.fromWeb(request, new Response(body, { status: response.status, headers }));
              }),
        );
      }),
    ),
  ).pipe(Layer.provide(http));
