/**
 * The Bedrock wire form of a structured-output request (story 69 fix, option (b) and the architect's four rules): a
 * schema over Bedrock's counted limits goes out as text, every other schema native and untouched.
 */
import { assert, describe, expect, it } from "@effect/vitest";
import * as Interpreting from "@kernel/agents/analyst/interpreting";
import * as Distiller from "@kernel/agents/distiller";
import { strict } from "@kernel/domain/decode";
import { PlannedQuery } from "@kernel/domain/query";
import {
  BEDROCK_LIMITS,
  domainCountsOf,
  encodeRequest,
  goesAsText,
  type Json,
  SCHEMA_SENTENCE,
  textSchemaOf,
  unfence,
} from "@kernel/kernel/gateway/providers/bedrockWire";
import { receiptPack } from "@kernel/test-utils/receiptPack";
import { Exit, Schema, SchemaAST } from "effect";
import { toCodecAnthropic } from "effect/ai/AnthropicStructuredOutput";
import { HttpClientRequest } from "effect/http";

/** The JSON text of the binding's schema for `schema` (what `AmazonBedrockLanguageModel` sends). */
const bindingSchemaOf = (schema: Schema.Top): string =>
  JSON.stringify(toCodecAnthropic(schema as Schema.Codec<unknown, unknown>).jsonSchema);

/** A Converse request as the binding builds it, with `schema` as its native output format. */
const converseRequest = (schema: Schema.Top) =>
  HttpClientRequest.post("/model/test-bedrock-model/converse").pipe(
    HttpClientRequest.bodyJsonUnsafe({
      system: [{ text: "The instructions." }],
      messages: [{ role: "user", content: [{ text: "The input." }] }],
      inferenceConfig: { maxTokens: 1000 },
      outputConfig: {
        textFormat: {
          type: "json_schema",
          structure: {
            jsonSchema: {
              schema: bindingSchemaOf(schema),
              name: SchemaAST.resolveIdentifier(schema.ast) ?? "generateObject",
            },
          },
        },
      },
    }),
  );

const bodyOf = (request: HttpClientRequest.HttpClientRequest): { readonly [key: string]: unknown } =>
  request.body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(request.body.body)) : {};

const NATIVE = [
  ["extraction", receiptPack.schemas.extraction.proposal],
  ["decision", receiptPack.schemas.decision.proposal],
  ["interpreting", Interpreting.Proposal],
  ["distiller", Distiller.Proposal],
] as const;

describe("which schemas go as text (rule 1)", () => {
  it("the planned query is over a counted limit: 38 optional parameters, so it goes as text", () => {
    const counts = domainCountsOf(JSON.parse(bindingSchemaOf(PlannedQuery)) as Json);
    console.log(`bedrock counts PlannedQuery ${JSON.stringify(counts)}`);
    assert.deepStrictEqual(counts, { unions: 2, optional: 38 });
    assert.isAbove(counts.optional, BEDROCK_LIMITS.optional);
    assert.isTrue(goesAsText(JSON.parse(bindingSchemaOf(PlannedQuery)) as Json));
  });

  it("the extraction, decision, interpreting and distiller schemas stay native and go out UNCHANGED", () => {
    // Compared with what the binding's codec builds today, through the layer, never a frozen snapshot: a schema that
    // changes (story 104's optional receipt keys) is still compared with its own codec output.
    for (const [name, schema] of NATIVE) {
      const counts = domainCountsOf(JSON.parse(bindingSchemaOf(schema)) as Json);
      console.log(`bedrock counts ${name} ${JSON.stringify(counts)}`);
      assert.isAtMost(counts.unions, BEDROCK_LIMITS.unions, name);
      assert.isAtMost(counts.optional, BEDROCK_LIMITS.optional, name);
      const request = converseRequest(schema);
      assert.strictEqual(encodeRequest(request), request, `${name} passes through the layer as the same request`);
    }
  });

  it("the counts read the domain's form: a nullable property is one optional; a union without null is one union", () => {
    const schema: Json = {
      type: "object",
      properties: {
        a: { anyOf: [{ type: "integer" }, { type: "null" }] },
        b: { type: ["string", "null"] },
        c: { anyOf: [{ type: "string" }, { type: "integer" }] },
        d: { anyOf: [{ type: "string" }, { type: "integer" }, { type: "null" }] },
        e: { anyOf: [{ type: "string" }] },
        f: { type: "object", properties: { g: { anyOf: [{ type: "integer" }, { type: "null" }] } } },
        i: {
          anyOf: [{ anyOf: [{ type: "string" }, { type: "integer" }], description: "described" }, { type: "null" }],
        },
      },
      $defs: { Copy: { type: "object", properties: { h: { anyOf: [{ type: "integer" }, { type: "null" }] } } } },
    };
    assert.deepStrictEqual(domainCountsOf(schema), { unions: 3, optional: 5 });
  });

  it("a schema that grows past a limit goes as text by the counts; one at the limits stays native", () => {
    const fieldsOf = (n: number) => {
      const fields: { [key: string]: Schema.optionalKey<Schema.Int> } = {};
      for (let i = 0; i < n; i++) fields[`f${i}`] = Schema.optionalKey(Schema.Int);
      return fields;
    };
    const atLimit = Schema.Struct(fieldsOf(24)).annotate({ identifier: "AtLimit" });
    const overLimit = Schema.Struct(fieldsOf(25)).annotate({ identifier: "OverLimit" });
    const native = converseRequest(atLimit);
    assert.strictEqual(encodeRequest(native), native);
    assert.isUndefined(
      (bodyOf(encodeRequest(converseRequest(overLimit))).outputConfig as { textFormat?: unknown } | undefined)
        ?.textFormat,
    );
  });
});

describe("what the layer adds to a text-form request (rule 3)", () => {
  it("no native output schema; one more system block: the fixed sentence, then the schema exactly as generated", () => {
    const sent = bodyOf(encodeRequest(converseRequest(PlannedQuery)));
    assert.isUndefined(sent.outputConfig);
    assert.deepStrictEqual(sent.system, [
      { text: "The instructions." },
      { text: `${SCHEMA_SENTENCE}\n${textSchemaOf(bindingSchemaOf(PlannedQuery))}` },
    ]);
    // Everything else as the binding built it.
    assert.deepStrictEqual(sent.messages, [{ role: "user", content: [{ text: "The input." }] }]);
    assert.deepStrictEqual(sent.inferenceConfig, { maxTokens: 1000 });
  });
});

/** A schema with every local `$ref` resolved against its `$defs`, and `$defs` removed. */
const resolved = (schema: Json): Json => {
  const defs =
    typeof schema === "object" && schema !== null && !Array.isArray(schema)
      ? ((schema as { $defs?: Record<string, Json> }).$defs ?? {})
      : {};
  const walk = (node: Json): Json => {
    if (Array.isArray(node)) return node.map(walk);
    if (typeof node !== "object" || node === null) return node;
    const object = node as Record<string, Json>;
    if (typeof object.$ref === "string") return walk(defs[object.$ref.slice("#/$defs/".length)] ?? null);
    const out: Record<string, Json> = {};
    for (const [key, value] of Object.entries(object))
      if (key !== "$defs") out[key] = key === "enum" ? value : walk(value);
    return out;
  };
  return walk(schema);
};

describe("the schema as text: each definition once (architecture 1.6.39, step b)", () => {
  const binding = bindingSchemaOf(PlannedQuery);
  const text = textSchemaOf(binding);

  it("is smaller: no unreferenced copy of the root, each shared filter and its description once", () => {
    const { $defs: _copy, ...root } = JSON.parse(binding) as { $defs?: unknown };
    console.log(
      `bedrock text schema PlannedQuery ${JSON.stringify({ binding: binding.length, root: JSON.stringify(root).length, text: text.length })}`,
    );
    assert.isBelow(text.length, JSON.stringify(root).length);
    for (const description of [
      "The id of a kind as the kernel gave it to a job; absent: every kind",
      "How many of the newest matching rows are shown with the answer",
      "Why the model calls were made",
    ]) {
      assert.strictEqual(text.split(description).length - 1, 1, description);
    }
  });

  it("resolving every reference gives back the binding's root, unchanged: structure only", () => {
    const { $defs: _copy, ...root } = JSON.parse(binding) as { $defs?: unknown };
    assert.deepStrictEqual(resolved(JSON.parse(text) as Json), root);
  });

  it("a schema with nothing repeated and no copy is sent as it is", () => {
    const plain = JSON.stringify({ type: "object", properties: { a: { type: "integer" } }, required: ["a"] });
    assert.strictEqual(textSchemaOf(plain), plain);
  });
});

describe("what counts as an answer (rule 4)", () => {
  const decode = Schema.decodeUnknownExit(
    Schema.fromJsonString(toCodecAnthropic(PlannedQuery as Schema.Codec<unknown, unknown>).codec),
    strict,
  );
  const object = '{"_tag":"jobs","filters":{},"rowCap":5}';

  it("one code fence around the whole text is removed", () => {
    assert.strictEqual(unfence(`\`\`\`json\n${object}\n\`\`\``), object);
    assert.strictEqual(unfence(`\`\`\`\n${object}\n\`\`\`\n`), object);
    assert.isTrue(Exit.isSuccess(decode(unfence(`\`\`\`json\n${object}\n\`\`\``))));
  });

  it("nothing cleverer: prose, a fence among prose, or two objects stay as sent and do not decode", () => {
    for (const text of [
      `Here is the query: ${object}`,
      `The query:\n\`\`\`json\n${object}\n\`\`\``,
      `${object}\n${object}`,
      `\`\`\`json\n${object}\n\`\`\`\nand more`,
    ]) {
      expect(unfence(text)).toBe(text);
      assert.isTrue(Exit.isFailure(decode(unfence(text))), text);
    }
  });
});
