/**
 * The live probe of the field check's statements (story 103, REQ-604, AD-23 rule 10): eight values scored by the real
 * scoring model against the owner's stored receipt image, through `Gateway.score` with the walk's field-check
 * definition built from the receipt pack's statements. Opt-in: it runs only with `KERNEL_LIVE_PROBE=1`,
 * `TYPESAFE_API_KEY`, `MODELS_FILE` and `KERNEL_PROBE_IMAGE` (the image's path); without them it reports skipped.
 *
 * It prints one line per case, `<field> <value> expected>=0.90|<0.90 got <p>`, or the failure's tag instead of the
 * probability. It prints no key, no header, no image path and no response text, and it asserts nothing about the
 * numbers: they go to the architect. The receipt pack comes from `@kernel/test-utils/receiptPack` (INV-26).
 *
 * Run it with vitest's `--disableConsoleIntercept`, or the lines of a passing run are not shown:
 * `bunx --bun vitest run --project=integration --disableConsoleIntercept <this file>`.
 */
import { readFileSync } from "node:fs";
import { assert, layer } from "@effect/vitest";
import { BootstrapConfig, type ModelsFile, microUsdPerMillionOf } from "@kernel/config/BootstrapConfig";
import { TypeSafeConfig } from "@kernel/config/TypeSafeConfig";
import { JobId, PriceListVersionId } from "@kernel/domain/ids";
import { type ModelReference, Provider, WorkingDay } from "@kernel/domain/vocabulary";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Gateway, gatewayOf } from "@kernel/kernel/gateway/Gateway";
import { PriceLists } from "@kernel/kernel/gateway/priceList";
import { packLayer } from "@kernel/kernel/pack";
import { Record, recordOf } from "@kernel/kernel/record/Record";
import { Settings } from "@kernel/kernel/settings/Settings";
import { fieldCheckDefinition, imageOf } from "@kernel/kernel/workflows/scoring";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { receiptPack } from "@kernel/test-utils/receiptPack";
import { stubBundleVersion, stubModels, stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { Config, Effect, Layer, Option, Schema } from "effect";
import { TestClock } from "effect/testing";

type Stub = typeof stubPack;
type Fields = Parameters<typeof receiptPack.scoredValues>[0];

// ── What the environment holds, read through Effect's `Config` and `@kernel/config` ───

/** An optional variable through Effect's `Config` (only `packages/config` reads the environment directly). */
const optional = (name: string) =>
  Effect.runSync(
    Effect.gen(function* () {
      return yield* Config.String(name).pipe(Config.withDefault(""));
    }),
  );

const optedIn = optional("KERNEL_LIVE_PROBE") === "1";
const imagePath = optional("KERNEL_PROBE_IMAGE");

const typeSafeConfig = Effect.runSync(
  Effect.option(
    Effect.provide(
      Effect.gen(function* () {
        return yield* TypeSafeConfig;
      }),
      TypeSafeConfig.layer,
    ),
  ),
);
const bootstrapConfig = Effect.runSync(
  Effect.option(
    Effect.provide(
      Effect.gen(function* () {
        return yield* BootstrapConfig;
      }),
      BootstrapConfig.layer,
    ),
  ),
);

/** The models file, when `MODELS_FILE` is set: read, or refused. */
const models: Option.Option<Option.Option<ModelsFile>> = Option.flatMap(bootstrapConfig, ({ models }) =>
  models._tag === "None"
    ? Option.none()
    : Option.some(models._tag === "Read" ? Option.some(models.models) : Option.none()),
);
const typeSafeKey = Option.flatMap(typeSafeConfig, (config) => config.apiKey);

const skip = !optedIn || imagePath === "" || Option.isNone(models) || Option.isNone(typeSafeKey);

/** The models file's scoring entry; fails the test when `MODELS_FILE` does not read. */
const scoringEntry = (): ModelsFile["scoring"] => {
  const file = Option.flatten(models);
  if (Option.isNone(file)) return assert.fail("MODELS_FILE did not read as a models file");
  return file.value.scoring;
};

const decodeProvider = Schema.decodeUnknownOption(Provider);

/** `<provider>:<model-id>`, split at the first `:`. */
const referenceOf = (text: string): ModelReference => {
  const at = text.indexOf(":");
  const provider = decodeProvider(at < 0 ? "" : text.slice(0, at));
  const modelId = text.slice(at + 1);
  if (Option.isNone(provider) || modelId === "") return assert.fail("the scoring reference is not <provider>:<id>");
  return { provider: provider.value, modelId };
};

const priceOf = (text: string): number => {
  const price = microUsdPerMillionOf(text);
  return price === undefined ? assert.fail("a scoring price is not a decimal") : price;
};

/** The image's media type from its first bytes: PNG or JPEG, else the test fails without naming the file. */
const mediaTypeOf = (bytes: Uint8Array): "image/png" | "image/jpeg" => {
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  return assert.fail("the probe image is neither PNG nor JPEG");
};

// ── The gateway in live mode ────────────────────────────────────────

const priceListVersionId = PriceListVersionId.make("01937a00-0000-7000-8000-0000000000ca");

const gatewayEnv = (reference: ModelReference, inputPrice: number, outputPrice: number) => {
  const base = Layer.mergeAll(Calendar.fixed(WorkingDay.make(3)), packLayer(stubPack));
  const services = Layer.mergeAll(
    Record.layer,
    Settings.fixed({
      bundle: stubBundleVersion,
      policy: stubPolicyVersion,
      models: { ...stubModels, scoring: reference },
    }),
    PriceLists.fixed({
      priceListVersionId,
      prices: [
        {
          ...reference,
          inputMicroUsdPerMillion: inputPrice,
          outputMicroUsdPerMillion: outputPrice,
          maxOutputTokens: 1_000_000,
        },
      ],
    }),
  ).pipe(Layer.provideMerge(base));
  return Gateway.layer({ mode: "live" }).pipe(Layer.provideMerge(services));
};

// ── The eight cases ─────────────────────────────────────────────────

/** The values the models read on the stored receipt. Only the date and the amount are scored. */
const truth: Fields = {
  receiptNumber: "probe",
  merchant: { name: "Probe", taxNumber: "probe", merchantClass: "probe" },
  date: "2026-12-09",
  amount: { minorUnits: 247_413, currency: "TRY" },
};

interface Case {
  readonly field: "date" | "amount";
  readonly fields: Fields;
  /** Whether the value is the receipt's: then it should reach the threshold. */
  readonly right: boolean;
}

const withDate = (date: string): Fields => ({ ...truth, date });
const withAmount = (minorUnits: number, currency = "TRY"): Fields => ({ ...truth, amount: { minorUnits, currency } });

const cases: ReadonlyArray<Case> = [
  { field: "date", fields: truth, right: true },
  { field: "amount", fields: truth, right: true },
  // Day and month swapped.
  { field: "date", fields: withDate("2026-09-12"), right: false },
  { field: "date", fields: withDate("2026-12-08"), right: false },
  // 2.47 TRY: the thousands mark read as the decimal mark.
  { field: "amount", fields: withAmount(247), right: false },
  // 247413.00 TRY: the decimal mark dropped.
  { field: "amount", fields: withAmount(24_741_300), right: false },
  { field: "amount", fields: withAmount(247_431), right: false },
  { field: "amount", fields: withAmount(247_413, "EUR"), right: false },
];

/**
 * Prints a line on the test's standard output. `@effect/vitest` swallows Effect's logs, so the result the owner
 * records is printed directly. Only field names, the case's own values, tags and numbers are passed in.
 */
const print = (line: string) => Effect.sync(() => console.log(line));

layer(freshDatabaseLayer("field_statement_live"), { timeout: 120_000 })("Field statements, live probe", (it) => {
  it.effect.skipIf(skip)(
    "eight field-check probabilities on the real scoring model (skipped without KERNEL_LIVE_PROBE=1, TYPESAFE_API_KEY, MODELS_FILE and KERNEL_PROBE_IMAGE)",
    () => {
      const entry = scoringEntry();
      const reference = referenceOf(entry.reference);
      assert.strictEqual(reference.provider, "typesafe");
      return Effect.gen(function* () {
        const bytes = new Uint8Array(readFileSync(imagePath));
        const record = yield* recordOf<Stub>();
        const imageId = yield* record.storeImage(bytes, mediaTypeOf(bytes));
        const gateway = yield* gatewayOf<Stub>();
        for (const probe of cases) {
          const scored = receiptPack.scoredValues(probe.fields);
          const value = scored.find((v) => v.field === probe.field)?.text ?? "";
          const expected = probe.right ? "expected>=0.90" : "expected<0.90";
          // The walk's field check input (`steps/fieldCheck.ts`): the image and each value under its field name.
          const values = scored.map((v) => ({ field: v.field, text: v.text }));
          const jobId = JobId.make(Bun.randomUUIDv7());
          const outcome = yield* TestClock.withLive(
            gateway.score({
              subject: { _tag: "Job", jobId },
              step: "field-check/student",
              purpose: "live",
              definition: fieldCheckDefinition(scored),
              images: [imageId],
              input: (images) => ({ image: imageOf(images), values }),
            }),
          ).pipe(
            Effect.map((result) => `got ${result.answers[probe.field]?.probability ?? "no-answer"}`),
            Effect.catch((error) => Effect.succeed(`failed ${error._tag}`)),
          );
          yield* print(`${probe.field} ${value} ${expected} ${outcome}`);
        }
      }).pipe(Effect.provide(gatewayEnv(reference, priceOf(entry.inputPrice), priceOf(entry.outputPrice))));
    },
    // Eight calls, each up to three attempts under the 20 s scoring timeout, with backoff between them.
    600_000,
  );
});
