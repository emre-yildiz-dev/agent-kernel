/**
 * The live probe of a receipt from another country (story 104, REQ-610, REQ-612, AD-23 rules 10 and 11). Opt-in: it
 * runs only with `KERNEL_LIVE_PROBE=1`, `KERNEL_PROBE_IMAGE` (the path of a CORD fixture under
 * `packages/sim/fixtures/receipts/`), `MODELS_FILE` (Bedrock student and teacher, TypeSafe scoring), Bedrock
 * credentials (`BEDROCK_CREDENTIALS_MODE=api-key` with `AWS_BEARER_TOKEN_BEDROCK`, or `explicit` with both keys) and
 * `TYPESAFE_API_KEY`; without them it reports skipped and creates nothing but its fresh database.
 *
 * 1. The real extraction, through `Gateway.run` with the receipt pack's bundle defaults: on the student (the models
 *    file's student, as the bundle's model), then on the teacher. For each it prints the ending, whether the fields
 *    decoded, whether the receipt number and the tax number are absent, and the date, the amount and the currency. It
 *    never prints a merchant's name, a receipt number or a tax number.
 * 2. The pack's rules on the teacher's fields (the student's when the teacher's did not decode): the seen key's
 *    presence, the triggers with the merchant unseen, and whether a kind is derived. Then the teacher's decision on
 *    those fields under the pack's default policy, through `Gateway.run`: the level the walk chooses when a trigger
 *    fires (REQ-610). It prints the ending and the outcome, never the reason.
 * 3. The field check on the real scoring model, through `Gateway.score` with the walk's field-check definition: the
 *    extracted values, one wrong amount, one wrong date, and the same total claimed in TRY (REQ-612: 0.90 or more
 *    waits for the architect before merge). The "true" values are the extraction's, and the line says which level
 *    read them; the wrong ones are derived from them mechanically. When the extraction already read TRY, the TRY row
 *    equals the true one and says so: it then measures nothing.
 *
 * Two modes, by `KERNEL_PROBE_EXPECT` (the architect's checks, architecture 1.6.37):
 *
 * - unset (a CORD fixture): all of the above, and the teacher's raw extraction text, capped at 2,000 characters, with
 *   the state of the two optional keys in it (a value, an empty string, null or missing), to find the cause of a
 *   `MalformedOutput`. Raw text is printed for a public fixture only.
 * - `turkish` (the owner's receipt, kept outside the repository): the student's and the teacher's extraction only,
 *   printing whether the receipt number and the tax number are present (never their values), the date and the
 *   amount. No raw text, no rules, no decision, no field check.
 *
 * It asserts nothing about live numbers, prints no key, header, image path or response text. The receipt pack comes
 * from `@kernel/test-utils/receiptPack` (INV-26). Run it with vitest's `--disableConsoleIntercept`:
 * `bunx --bun vitest run --project=integration --disableConsoleIntercept <this file>`.
 */
import { readFileSync } from "node:fs";
import { assert, layer } from "@effect/vitest";
import { BedrockConfig } from "@kernel/config/BedrockConfig";
import { BootstrapConfig, type ModelsFile, microUsdPerMillionOf } from "@kernel/config/BootstrapConfig";
import { TypeSafeConfig } from "@kernel/config/TypeSafeConfig";
import {
  BundleVersionId,
  type ImageId,
  JobId,
  MemoryVersionId,
  PolicyVersionId,
  PriceListVersionId,
} from "@kernel/domain/ids";
import { type ModelReference, Provider, WorkingDay } from "@kernel/domain/vocabulary";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Gateway, gatewayOf } from "@kernel/kernel/gateway/Gateway";
import { PriceLists } from "@kernel/kernel/gateway/priceList";
import { packLayer } from "@kernel/kernel/pack";
import { Record, recordOf } from "@kernel/kernel/record/Record";
import { type BundleVersion, type PolicyVersion, Settings } from "@kernel/kernel/settings/Settings";
import { fieldCheckDefinition, imageOf } from "@kernel/kernel/workflows/scoring";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { receiptPack } from "@kernel/test-utils/receiptPack";
import { Config, DateTime, Effect, Layer, Option, Schema } from "effect";
import { Telemetry } from "effect/ai";
import { TestClock } from "effect/testing";

type Receipts = typeof receiptPack;
type Fields = Parameters<Receipts["scoredValues"]>[0];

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
/** `turkish`: the image is a Turkish receipt that prints both numbers; only the two extractions run, no raw text. */
const expectMode = optional("KERNEL_PROBE_EXPECT");
const turkish = expectMode === "turkish";

/** The most raw output text the probe prints: only for a fixture, never in `turkish` mode. */
const RAW_CAP = 2_000;

/** What an optional key holds in a raw answer: a value, an empty string, null, or nothing. */
const keyState = (value: unknown): string =>
  value === undefined ? "missing" : value === null ? "null" : value === "" ? "empty-string" : "value";

/** The two optional keys' states in the raw text, when it parses as JSON; never their values. */
const rawDiagnosis = (text: string): string => {
  try {
    const parsed = JSON.parse(text) as { receiptNumber?: unknown; merchant?: { taxNumber?: unknown } } | null;
    if (parsed === null || typeof parsed !== "object") return "not an object";
    return `receiptNumber=${keyState(parsed.receiptNumber)} taxNumber=${keyState(parsed.merchant?.taxNumber)}`;
  } catch {
    return "not JSON";
  }
};

/** A config service read once, or none when it does not read (a refused Bedrock mode included). */
const readOnce = <A>(effect: Effect.Effect<Option.Option<A>>): Option.Option<A> =>
  Effect.runSync(effect.pipe(Effect.catchDefect(() => Effect.succeed(Option.none<A>()))));

const typeSafeKey = Option.flatMap(
  readOnce(
    Effect.option(
      Effect.provide(
        Effect.gen(function* () {
          return yield* TypeSafeConfig;
        }),
        TypeSafeConfig.layer,
      ),
    ),
  ),
  (config) => config.apiKey,
);

const bedrockReady = Option.exists(
  readOnce(
    Effect.option(
      Effect.provide(
        Effect.gen(function* () {
          return yield* BedrockConfig;
        }),
        BedrockConfig.layer,
      ),
    ),
  ),
  (config) =>
    config.credentialsMode === "api-key"
      ? Option.isSome(config.apiKey)
      : config.credentialsMode === "explicit" &&
        Option.isSome(config.accessKeyId) &&
        Option.isSome(config.secretAccessKey),
);

const modelsFile: Option.Option<ModelsFile> = Option.flatMap(
  readOnce(
    Effect.option(
      Effect.provide(
        Effect.gen(function* () {
          return yield* BootstrapConfig;
        }),
        BootstrapConfig.layer,
      ),
    ),
  ),
  ({ models }) => (models._tag === "Read" ? Option.some(models.models) : Option.none()),
);

const skip = !optedIn || imagePath === "" || !bedrockReady || Option.isNone(typeSafeKey) || Option.isNone(modelsFile);

const decodeProvider = Schema.decodeUnknownOption(Provider);

/** `<provider>:<model-id>`, split at the first `:`. */
const referenceOf = (text: string): ModelReference => {
  const at = text.indexOf(":");
  const provider = decodeProvider(at < 0 ? "" : text.slice(0, at));
  const modelId = text.slice(at + 1);
  if (Option.isNone(provider) || modelId === "") return assert.fail("a reference is not <provider>:<id>");
  return { provider: provider.value, modelId };
};

const priceOf = (text: string): number =>
  microUsdPerMillionOf(text) ?? assert.fail("a price in the models file is not a decimal");

/** The image's media type from its first bytes: PNG or JPEG, else the test fails without naming the file. */
const mediaTypeOf = (bytes: Uint8Array): "image/png" | "image/jpeg" => {
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  return assert.fail("the probe image is neither PNG nor JPEG");
};

// ── The gateway in live mode, with the receipt pack's defaults ───────

const priceListVersionId = PriceListVersionId.make("01937a00-0000-7000-8000-0000000001a4");

const policy: PolicyVersion<Receipts> = {
  policyVersionId: PolicyVersionId.make("01937a00-0000-7000-8000-0000000001a1"),
  storedAt: DateTime.makeUnsafe("2026-12-01T00:00:00Z"),
  policy: receiptPack.defaults.policy,
};

const gatewayEnv = (file: ModelsFile) => {
  const student = referenceOf(file.student.reference);
  const teacher = referenceOf(file.teacher.reference);
  const scoring = referenceOf(file.scoring.reference);
  assert.strictEqual(student.provider, "bedrock", "the probe runs the student on Bedrock");
  assert.strictEqual(teacher.provider, "bedrock", "the probe runs the teacher on Bedrock");
  assert.strictEqual(scoring.provider, "typesafe", "the probe scores on TypeSafe");
  // The receipt pack's own bundle defaults: the extractor's instructions are unchanged (REQ-609).
  const bundle: BundleVersion<Receipts> = {
    bundleVersionId: BundleVersionId.make("01937a00-0000-7000-8000-0000000001a2"),
    approvedAt: DateTime.makeUnsafe("2026-12-01T00:00:00Z"),
    bundle: {
      model: student,
      memoryVersionId: MemoryVersionId.make("01937a00-0000-7000-8000-0000000001a3"),
      instructions: receiptPack.defaults.instructions,
      examples: [],
      values: receiptPack.defaults.bundleValues,
    },
  };
  const entries = [
    { reference: student, entry: file.student },
    { reference: teacher, entry: file.teacher },
    { reference: scoring, entry: file.scoring },
  ];
  const base = Layer.mergeAll(Calendar.fixed(WorkingDay.make(3)), packLayer(receiptPack));
  const services = Layer.mergeAll(
    Record.layer,
    Settings.fixed({ bundle, policy, models: { teacher, scoring, analyst: teacher } }),
    PriceLists.fixed({
      priceListVersionId,
      prices: entries.map(({ reference, entry }) => ({
        ...reference,
        inputMicroUsdPerMillion: priceOf(entry.inputPrice),
        outputMicroUsdPerMillion: priceOf(entry.outputPrice),
        maxOutputTokens: entry.maxOutputTokens,
      })),
    }),
  ).pipe(Layer.provideMerge(base));
  return Gateway.layer({ mode: "live" }).pipe(Layer.provideMerge(services));
};

// ── What the probe prints ───────────────────────────────────────────

/**
 * Prints a line on the test's standard output. `@effect/vitest` swallows Effect's logs, so the result the owner
 * records is printed directly. Only tags, booleans, numbers, dates and currency codes are passed in.
 */
const print = (line: string) => Effect.sync(() => console.log(line));

const decodeFields = Schema.decodeUnknownOption(receiptPack.schemas.extraction.proposal);

/**
 * One extraction at `level`: its ending and, when it proposed, the decoded fields. With `raw`, the answer's text is
 * kept through the span transformer the gateway hands every response to, before it decodes, and printed capped.
 */
const extract = (level: "student" | "teacher", imageId: ImageId, raw = false) =>
  Effect.gen(function* () {
    const gateway = yield* gatewayOf<Receipts>();
    const jobId = JobId.make(Bun.randomUUIDv7());
    const texts: Array<string> = [];
    const keep: Telemetry.SpanTransformer = (transformed) => {
      const parts = transformed.response as ReadonlyArray<{ readonly type: string; readonly text?: string }>;
      texts.push(
        parts.flatMap((part) => (part.type === "text" && part.text !== undefined ? [part.text] : [])).join(""),
      );
    };
    const result = yield* TestClock.withLive(
      gateway.run({
        identity: "extraction",
        input: { imageId, budgetLimit: 50_000 },
        images: [imageId],
        level,
        purpose: "live",
        subject: { _tag: "Job", jobId },
        step: `extract/${level}`,
      }),
    ).pipe(raw ? Effect.provideService(Telemetry.CurrentSpanTransformer, keep) : (effect) => effect);
    const fields = result.ending._tag === "Proposed" ? decodeFields(result.ending.proposal) : Option.none();
    const shown = Option.match(fields, {
      onNone: () => "decoded=no",
      onSome: (f) =>
        [
          "decoded=yes",
          `receiptNumber=${f.receiptNumber === undefined ? "absent" : "present"}`,
          `taxNumber=${f.merchant.taxNumber === undefined ? "absent" : "present"}`,
          `date=${f.date}`,
          `amount=${receiptPack.scoredValues(f)[0].text}`,
          `currency=${f.amount.currency}`,
        ].join(" "),
    });
    yield* print(`extraction ${level} ending=${result.ending._tag} ${shown}`);
    if (raw) {
      // One text per attempt; the last attempt is the one the run ended on.
      const text = texts.at(-1);
      if (text === undefined) yield* print(`extraction ${level} raw: not captured (cause not established)`);
      else {
        yield* print(`extraction ${level} raw attempts=${texts.length} diagnosis: ${rawDiagnosis(text)}`);
        yield* print(`extraction ${level} raw (first ${RAW_CAP} chars): ${text.slice(0, RAW_CAP)}`);
      }
    }
    return fields;
  });

/** The day after `date` (`YYYY-MM-DD`), by the calendar: a wrong date that is still a real day. */
const nextDay = (date: string): string => {
  const next = new Date(`${date}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return next.toISOString().slice(0, 10);
};

interface Case {
  readonly label: string;
  readonly field: "date" | "amount";
  readonly fields: Fields;
  readonly expected: string;
}

/** The five field-check cases from the extracted fields. */
const casesOf = (truth: Fields): ReadonlyArray<Case> => [
  { label: "true-date", field: "date", fields: truth, expected: "expected>=0.90" },
  { label: "true-amount", field: "amount", fields: truth, expected: "expected>=0.90" },
  { label: "wrong-date", field: "date", fields: { ...truth, date: nextDay(truth.date) }, expected: "expected<0.90" },
  {
    label: "wrong-amount",
    field: "amount",
    fields: { ...truth, amount: { ...truth.amount, minorUnits: truth.amount.minorUnits + 1_000 } },
    expected: "expected<0.90",
  },
  // REQ-612: the same number claimed in lira. 0.90 or more waits for the architect before merge.
  {
    label: "claimed-in-TRY",
    field: "amount",
    fields: { ...truth, amount: { ...truth.amount, currency: "TRY" } },
    expected:
      truth.amount.currency === "TRY"
        ? "MEANINGLESS: the extraction already read TRY, so this row equals true-amount"
        : "expected<0.90 (REQ-612: >=0.90 goes to the architect)",
  },
];

layer(freshDatabaseLayer("foreign_receipt_live"), { timeout: 900_000 })("A foreign receipt, live probe", (it) => {
  it.effect.skipIf(skip)(
    "extraction on the Bedrock student and teacher, then the field check on the real scoring model (skipped without KERNEL_LIVE_PROBE=1, KERNEL_PROBE_IMAGE, MODELS_FILE, Bedrock credentials and TYPESAFE_API_KEY)",
    () => {
      const file = Option.getOrThrow(modelsFile);
      if (expectMode !== "" && !turkish) assert.fail("KERNEL_PROBE_EXPECT is unset or turkish");
      return Effect.gen(function* () {
        const bytes = new Uint8Array(readFileSync(imagePath));
        const record = yield* recordOf<Receipts>();
        const imageId = yield* record.storeImage(bytes, mediaTypeOf(bytes));

        // 1. The extraction, student then teacher. The teacher's raw text for a fixture only (the architect's check b).
        const student = yield* extract("student", imageId);
        const teacher = yield* extract("teacher", imageId, !turkish);
        if (turkish) {
          // The architect's check a: a Turkish receipt still gives both numbers. Nothing else runs on the owner's image.
          yield* print("turkish mode: expected receiptNumber=present taxNumber=present at both levels");
          return;
        }
        const source = Option.isSome(teacher) ? "teacher" : Option.isSome(student) ? "student" : undefined;
        const truth = Option.getOrUndefined(Option.orElse(teacher, () => student));
        if (truth === undefined || source === undefined) {
          yield* print("no level decoded fields: the field check and the rules are not run");
          return;
        }

        // 2. The pack's rules on the extracted fields, with the merchant unseen.
        const seenKey = receiptPack.seenKey(truth);
        const triggers = receiptPack.fireTriggers({
          fields: truth,
          values: receiptPack.defaults.bundleValues,
          policy: policy.policy,
          // No earlier job in this database: unseen, as the level step finds it for a new merchant or no seen key.
          seen: false,
          policyNewer: false,
        });
        // The category is the scoring model's in the walk; any listed label shows whether a band can be derived.
        const { kind } = receiptPack.deriveKind({ fields: truth, policy: policy.policy, category: "other" });
        yield* print(
          `rules on the ${source}'s fields: seenKey=${seenKey === undefined ? "absent" : "present"} triggers=${triggers.join(",") || "none"} kind=${kind === undefined ? "none" : "derived"}`,
        );

        // The teacher's decision on the extracted fields: what the walk runs when a trigger fires (REQ-610).
        const decisionJob = JobId.make(Bun.randomUUIDv7());
        const decision = yield* TestClock.withLive(
          (yield* gatewayOf<Receipts>()).run({
            identity: "decision",
            input: {
              fields: truth,
              policyVersionId: policy.policyVersionId,
              policy: policy.policy,
              precedents: [],
              budgetLimit: 50_000,
            },
            level: "teacher",
            purpose: "live",
            subject: { _tag: "Job", jobId: decisionJob },
            step: "decide/teacher",
          }),
        );
        const outcome = decision.ending._tag === "Proposed" ? decision.ending.proposal.outcome : "none";
        yield* print(`decision teacher ending=${decision.ending._tag} outcome=${outcome}`);

        // 3. The field check on the real scoring model.
        yield* print(`field check: the true values are the ${source}'s extraction`);
        const gateway = yield* gatewayOf<Receipts>();
        for (const probe of casesOf(truth)) {
          const scored = receiptPack.scoredValues(probe.fields);
          const value = scored.find((v) => v.field === probe.field)?.text ?? "";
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
          yield* print(`${probe.label} ${probe.field} ${value} ${probe.expected} ${outcome}`);
        }
      }).pipe(Effect.provide(gatewayEnv(file)));
    },
    // Two extractions, one decision and five scoring calls, each up to three attempts under their timeouts, with backoff.
    900_000,
  );
});
