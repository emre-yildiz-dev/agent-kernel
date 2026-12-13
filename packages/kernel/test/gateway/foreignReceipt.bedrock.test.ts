/**
 * A receipt from another country on Bedrock's native structured output (story 104, REQ-605, REQ-606, AD-23 rule 11).
 * The receipt pack's fields make the receipt number and the tax number optional keys. Effect's Anthropic codec, which
 * the Bedrock binding uses, sends an optional key as a REQUIRED property whose type admits `null`, and decodes `null`
 * back to an absent key; the gateway re-decodes the text through the same codec with `strict` (REQ-487). The student
 * and the teacher share the schema: it depends on the identity, not on the model.
 *
 * Bedrock's limits as met on the live path: it refused `$defs` beside a root `anyOf`, and more than 16 union-typed
 * properties. The extraction's schema keeps an object at its root and gains two union-typed properties, which its
 * `$defs` copy repeats: four in all, counted with the copy, far under 16.
 *
 * The real `@effect/ai-amazon-bedrock` provider runs over the in-process stub transport with placeholder keys: no
 * request leaves the process. The pack comes from `@kernel/test-utils/receiptPack` (INV-26).
 */
import { assert, describe, expect, it } from "@effect/vitest";
import { strict } from "@kernel/domain/decode";
import { providerCodecs } from "@kernel/kernel/gateway/providers";
import { bedrockModels } from "@kernel/kernel/gateway/providers/bedrock";
import { objectAnswer, stubBedrock } from "@kernel/test-utils/bedrockStub";
import { receiptPack } from "@kernel/test-utils/receiptPack";
import { Effect, Exit, Schema } from "effect";
import { LanguageModel } from "effect/ai";
import { bedrockReference, stubConfig, textFormatOf } from "./bedrockSupport.js";

const Fields = receiptPack.schemas.extraction.proposal;

/** A foreign receipt as the model answers it on the wire: both absent numbers as `null`. */
const wireAnswer = {
  receiptNumber: null,
  merchant: { name: "Warung", taxNumber: null, merchantClass: "restaurant" },
  date: "2026-12-11",
  amount: { minorUnits: 4_550_000, currency: "IDR" },
};

type Json = { readonly [key: string]: unknown };

/** Whether a JSON schema admits `null`: `type` is or holds `"null"`, or a branch of `anyOf` does. */
const allowsNull = (schema: unknown): boolean => {
  if (typeof schema !== "object" || schema === null) return false;
  const { type, anyOf } = schema as { type?: unknown; anyOf?: unknown };
  if (type === "null" || (Array.isArray(type) && type.includes("null"))) return true;
  return Array.isArray(anyOf) && anyOf.some(allowsNull);
};

/** The union-typed properties of a JSON schema, `$defs` excluded, by dotted path. */
const unionProperties = (schema: Json, path = ""): ReadonlyArray<string> => {
  const properties = (schema.properties ?? {}) as { readonly [key: string]: Json };
  return Object.entries(properties).flatMap(([key, value]) => {
    const here = path === "" ? key : `${path}.${key}`;
    const union = Array.isArray(value.anyOf) || Array.isArray(value.type);
    return [...(union ? [here] : []), ...unionProperties(value, here)];
  });
};

describe("the receipt fields on Bedrock's native structured output (story 104)", () => {
  it.effect("sends both optional keys as required and nullable, and reads null back as an absent key", () =>
    Effect.gen(function* () {
      const stub = stubBedrock(() => objectAnswer(wireAnswer));
      const layerOf = yield* bedrockModels({ config: stubConfig(), http: stub.layer });
      const exit = yield* Effect.exit(
        LanguageModel.generateObject({ prompt: "Read the receipt.", schema: Fields }).pipe(
          Effect.provide(layerOf(bedrockReference.modelId, {})),
        ),
      );
      assert.isTrue(Exit.isSuccess(exit), "the binding decodes the answer");
      if (Exit.isSuccess(exit)) {
        const value = exit.value.value as Json & { readonly merchant: Json };
        expect(Object.hasOwn(value, "receiptNumber")).toBe(false);
        expect(Object.hasOwn(value.merchant, "taxNumber")).toBe(false);
      }
      const request = stub.requests[0];
      assert.isDefined(request);
      if (request === undefined) return;
      const format = textFormatOf(request);
      assert.strictEqual(format?.type, "json_schema");
      assert.strictEqual(format?.name, "ReceiptFields");
      const schema = (format?.schema ?? {}) as Json;
      // An object at the root, never a root anyOf.
      expect(schema.type).toBe("object");
      expect(schema.anyOf).toBeUndefined();
      const properties = schema.properties as { readonly [key: string]: Json };
      const merchant = properties.merchant as Json & { readonly properties: { readonly [key: string]: Json } };
      expect(schema.required).toContain("receiptNumber");
      expect(merchant.required).toContain("taxNumber");
      expect(allowsNull(properties.receiptNumber)).toBe(true);
      expect(allowsNull(merchant.properties.taxNumber)).toBe(true);
      // Name, class, date and amount stay required and never admit null.
      expect(merchant.required).toEqual(expect.arrayContaining(["name", "merchantClass"]));
      expect(schema.required).toEqual(expect.arrayContaining(["merchant", "date", "amount"]));
      expect(allowsNull(merchant.properties.name)).toBe(false);
      expect(allowsNull(properties.date)).toBe(false);
      // The two keys are the only union-typed properties; with the `$defs` copy counted, four, far under Bedrock's 16.
      expect(unionProperties(schema)).toEqual(["receiptNumber", "merchant.taxNumber"]);
      const defs = Object.values((schema.$defs ?? {}) as { readonly [key: string]: Json });
      const all = [...unionProperties(schema), ...defs.flatMap((def) => unionProperties(def))];
      expect(all.length).toBeLessThanOrEqual(4);
    }),
  );

  it("the gateway's strict re-decode reads null as absent and refuses an empty string", () => {
    const { codec } = providerCodecs.bedrock(Fields as Schema.Codec<unknown, unknown>);
    const decode = Schema.decodeUnknownExit(Schema.fromJsonString(codec), strict);
    const read = decode(JSON.stringify(wireAnswer));
    assert.isTrue(Exit.isSuccess(read));
    if (Exit.isSuccess(read)) {
      const value = read.value as Json & { readonly merchant: Json };
      expect(Object.hasOwn(value, "receiptNumber")).toBe(false);
      expect(Object.hasOwn(value.merchant, "taxNumber")).toBe(false);
    }
    expect(Exit.isSuccess(decode(JSON.stringify({ ...wireAnswer, receiptNumber: "" })))).toBe(false);
    const emptyTax = { ...wireAnswer, merchant: { ...wireAnswer.merchant, taxNumber: "" } };
    expect(Exit.isSuccess(decode(JSON.stringify(emptyTax)))).toBe(false);
  });
});
