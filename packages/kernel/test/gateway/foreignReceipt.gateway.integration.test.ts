/**
 * The receipt fields through the gateway on the Bedrock stub (story 104, the architect's check b, architecture
 * 1.6.37). It proves offline the two things the live probe relies on to name the cause of a teacher's
 * `MalformedOutput`:
 *
 * - a `Telemetry.CurrentSpanTransformer` provided around `Gateway.run` receives the answer's raw text, also when the
 *   answer does not decode (the gateway hands its response to an outer transformer before it decodes);
 * - an empty string for an absent tax number ends the run `MalformedOutput` (the strict decode refuses it), while
 *   `null` reads as an absent key and the run proposes.
 *
 * The real `@effect/ai-amazon-bedrock` provider runs over the in-process stub with placeholder keys: no request leaves
 * the process. The pack comes from `@kernel/test-utils/receiptPack` (INV-26).
 */
import { assert, layer } from "@effect/vitest";
import { BundleVersionId, JobId, MemoryVersionId, PolicyVersionId } from "@kernel/domain/ids";
import { WorkingDay } from "@kernel/domain/vocabulary";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Gateway, gatewayOf } from "@kernel/kernel/gateway/Gateway";
import { PriceLists } from "@kernel/kernel/gateway/priceList";
import { packLayer } from "@kernel/kernel/pack";
import { Record, recordOf } from "@kernel/kernel/record/Record";
import { Settings } from "@kernel/kernel/settings/Settings";
import { objectAnswer, stubBedrock } from "@kernel/test-utils/bedrockStub";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { receiptPack } from "@kernel/test-utils/receiptPack";
import { DateTime, Effect, Layer } from "effect";
import { Telemetry } from "effect/ai";
import { bedrockOver, bedrockReference, pricesOf } from "./bedrockSupport.js";
import { syntheticPng } from "./fixtures/syntheticPng.js";

type Receipts = typeof receiptPack;

const gatewayEnv = (stub: ReturnType<typeof stubBedrock>) => {
  const base = Layer.mergeAll(Calendar.fixed(WorkingDay.make(3)), packLayer(receiptPack));
  const services = Layer.mergeAll(
    Record.layer,
    Settings.fixed({
      bundle: {
        bundleVersionId: BundleVersionId.make("01937a00-0000-7000-8000-0000000001b1"),
        approvedAt: DateTime.makeUnsafe("2026-12-01T00:00:00Z"),
        bundle: {
          model: bedrockReference,
          memoryVersionId: MemoryVersionId.make("01937a00-0000-7000-8000-0000000001b2"),
          instructions: receiptPack.defaults.instructions,
          examples: [],
          values: receiptPack.defaults.bundleValues,
        },
      },
      policy: {
        policyVersionId: PolicyVersionId.make("01937a00-0000-7000-8000-0000000001b3"),
        storedAt: DateTime.makeUnsafe("2026-12-01T00:00:00Z"),
        policy: receiptPack.defaults.policy,
      },
      models: { teacher: bedrockReference, scoring: bedrockReference, analyst: bedrockReference },
    }),
    PriceLists.fixed(pricesOf(bedrockReference)),
  ).pipe(Layer.provideMerge(base));
  return Gateway.layer({ mode: "live", providers: bedrockOver(stub) }).pipe(Layer.provideMerge(services));
};

const answerWith = (taxNumber: unknown) => ({
  receiptNumber: null,
  merchant: { name: "Warung", taxNumber, merchantClass: "restaurant" },
  date: "2026-12-11",
  amount: { minorUnits: 4_550_000, currency: "IDR" },
});

/** One teacher extraction over `stub`, with a transformer that keeps every answer's text. */
const extractKeepingText = (stub: ReturnType<typeof stubBedrock>, seed: number) =>
  Effect.gen(function* () {
    const record = yield* recordOf<Receipts>();
    const imageId = yield* record.storeImage(syntheticPng(seed), "image/png");
    const jobId = JobId.make(Bun.randomUUIDv7());
    const texts: Array<string> = [];
    const keep: Telemetry.SpanTransformer = (transformed) => {
      const parts = transformed.response as ReadonlyArray<{ readonly type: string; readonly text?: string }>;
      texts.push(
        parts.flatMap((part) => (part.type === "text" && part.text !== undefined ? [part.text] : [])).join(""),
      );
    };
    const result = yield* (yield* gatewayOf<Receipts>())
      .run({
        identity: "extraction",
        input: { imageId, budgetLimit: 50_000 },
        images: [imageId],
        level: "teacher",
        purpose: "live",
        subject: { _tag: "Job", jobId },
        step: "extract/teacher",
      })
      .pipe(Effect.provideService(Telemetry.CurrentSpanTransformer, keep));
    return { ending: result.ending, texts };
  }).pipe(Effect.provide(gatewayEnv(stub)));

layer(freshDatabaseLayer("foreign_receipt_gateway"), { timeout: 120_000 })(
  "A foreign receipt through the gateway on the Bedrock stub",
  (it) => {
    it.effect("an empty tax number ends MalformedOutput, and the outer transformer still gets the raw text", () =>
      Effect.gen(function* () {
        const { ending, texts } = yield* extractKeepingText(
          stubBedrock(() => objectAnswer(answerWith(""))),
          41,
        );
        assert.strictEqual(ending._tag, "MalformedOutput");
        const text = texts.at(-1) ?? "";
        assert.include(text, '"taxNumber":""');
      }),
    );

    it.effect("null for the tax number reads as absent: the run proposes, and the text is kept too", () =>
      Effect.gen(function* () {
        const { ending, texts } = yield* extractKeepingText(
          stubBedrock(() => objectAnswer(answerWith(null))),
          42,
        );
        assert.strictEqual(ending._tag, "Proposed");
        if (ending._tag === "Proposed") {
          const merchant = (ending.proposal as { readonly merchant: object }).merchant;
          assert.isFalse(Object.hasOwn(merchant, "taxNumber"));
        }
        assert.include(texts.at(-1) ?? "", '"taxNumber":null');
      }),
    );
  },
);
