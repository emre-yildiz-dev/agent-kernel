/**
 * The walk on Bedrock (story 27), built from the stub pack on `WorkflowTestLive` against a fresh database: REQ-148 (at
 * the daily cap the job is handed off, its record holding `ModelCallFailed{daily-cap}`), REQ-342 (an image's marker
 * stays in `record.images` and the provider's request only) and REQ-337 (the extraction's Bedrock request and the
 * scoring model's TypeSafe request carry the same bytes, the image id's).
 *
 * The gateway is composed here with `GatewayOptions.providers`: Bedrock's real provider over the in-process stub
 * (placeholder keys), and for REQ-337 TypeSafe's real provider over story 28's local stub endpoint. Each test runs on a
 * UTC day of its own (`atDay`), so the cap's seeded spend never reaches another test.
 */
import { assert, expect, layer } from "@effect/vitest";
import { type ImageId, JobId } from "@kernel/domain/ids";
import { Kind, type ModelReference, WorkingDay } from "@kernel/domain/vocabulary";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Gateway } from "@kernel/kernel/gateway/Gateway";
import { PriceLists } from "@kernel/kernel/gateway/priceList";
import type { ProviderOverrides } from "@kernel/kernel/gateway/providers";
import { typeSafeDecisions } from "@kernel/kernel/gateway/providers/typeSafe";
import { packLayer } from "@kernel/kernel/pack";
import { Record } from "@kernel/kernel/record/Record";
import { Settings } from "@kernel/kernel/settings/Settings";
import { defaultSettingValues } from "@kernel/kernel/settings/SettingValues";
import { walkOf } from "@kernel/kernel/workflows/walk";
import { everythingTheExporterShips, recordingTracing } from "@kernel/observability/spans/spanRecorder";
import { bodyOf, objectAnswer, stubBedrock } from "@kernel/test-utils/bedrockStub";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { type RightAnswerRow, RightAnswers, layer as scriptedLayer } from "@kernel/test-utils/scriptedProvider";
import { stubBundleVersion, stubModels, stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { Effect, Exit, Layer, Logger, Redacted } from "effect";
import { Base64 } from "effect/encoding";
import type { HttpClientRequest } from "effect/http";
import { SqlClient } from "effect/sql/SqlClient";
import {
  decisionReaders,
  engineFor,
  ladderEarning,
  memoryHolding,
  receive,
  runWalk,
  storedOfJob,
  walkEnd,
} from "../workflows/support.js";
import {
  atDay,
  bedrockOver,
  bedrockReference,
  imageBlocksOf,
  pricesOf,
  seedSpend,
  sha256OfBase64,
} from "./bedrockSupport.js";
import { syntheticPng } from "./fixtures/syntheticPng.js";
import { answerAll, stubEndpoint } from "./typeSafeStub.js";

const walk = walkOf(stubPack);

const newJobId = () => JobId.make(Bun.randomUUIDv7());
const stubItem = (imageId: ImageId) => ({ title: "A book", imageId });
const sha256 = (bytes: Uint8Array): ImageId => new Bun.CryptoHasher("sha256").update(bytes).digest("hex") as ImageId;

const ruling = { outcome: "yes", ruleId: "r1", reason: "Rule r1 covers books.", confidence: 0.9, precedent: null };

/** The object a Converse request asks for natively (`outputConfig.textFormat`): the step it serves. */
const objectOf = (request: HttpClientRequest.HttpClientRequest): string | undefined =>
  (
    bodyOf(request).outputConfig as
      | { readonly textFormat?: { readonly structure?: { readonly jsonSchema?: { readonly name?: string } } } }
      | undefined
  )?.textFormat?.structure?.jsonSchema?.name;

/** A Bedrock stub that reads every image as books and rules yes on r1, with usage. */
const answeringStub = () =>
  stubBedrock((request) =>
    objectOf(request) === "StubRuling"
      ? objectAnswer(ruling, { inputTokens: 300, outputTokens: 40 })
      : objectAnswer({ topic: "books", size: 3 }, { inputTokens: 1_700, outputTokens: 30 }),
  );

/** A scripted scoring row for an image: every score 0.95, the category `special`. */
const scoringRow = (imageId: ImageId, jobId: JobId): RightAnswerRow => ({
  receiptNumber: jobId,
  imageId,
  kind: Kind.make("special/r1"),
  subKind: "a",
  answers: {
    StubReading: { right: { topic: "books", size: 3 } },
    legible: { right: 0.95 },
    topic: { right: 0.95 },
    size: { right: 0.95 },
    category: { right: "special" },
    StubRuling: { right: { outcome: "yes", ruleId: "r1", reason: "Rule r1 covers books.", confidence: 0.9 } },
  },
});

/**
 * The kernel's services over the file's `Db`, with the student and the teacher on Bedrock, the scoring model on
 * `scoring`, the scripted slot (for a scripted scoring reference) and the provider overrides.
 */
const servicesOn = (a: {
  readonly mode: "live" | "simulation";
  readonly scoring: ModelReference;
  readonly providers: ProviderOverrides;
  readonly rows?: ReadonlyArray<RightAnswerRow>;
}) => {
  const base = Layer.mergeAll(Calendar.fixed(WorkingDay.make(3)), packLayer(stubPack));
  const services = Layer.mergeAll(
    Record.layer,
    Settings.fixed({
      bundle: { ...stubBundleVersion, bundle: { ...stubBundleVersion.bundle, model: bedrockReference } },
      policy: stubPolicyVersion,
      models: { ...stubModels, teacher: bedrockReference, scoring: a.scoring },
      values: defaultSettingValues,
    }),
    PriceLists.fixed(pricesOf(bedrockReference)),
    RightAnswers.inMemory(a.rows ?? [], decisionReaders),
    ladderEarning([]),
    memoryHolding([]),
  ).pipe(Layer.provideMerge(base));
  return Gateway.layer({ mode: a.mode, scripted: scriptedLayer, providers: a.providers }).pipe(
    Layer.provideMerge(services),
  );
};

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

const crc32 = (bytes: Uint8Array): number => {
  let c = 0xffffffff;
  for (const byte of bytes) c = (crcTable[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

/** A synthetic PNG with `text` in a `tEXt` chunk (keyword `Comment`) right after its IHDR. */
const pngWithText = (seed: number, text: string): Uint8Array => {
  const png = syntheticPng(seed, 300, 300);
  const data = new TextEncoder().encode(`Comment\u0000${text}`);
  const chunk = new Uint8Array(12 + data.length);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.length);
  chunk.set(new TextEncoder().encode("tEXt"), 4);
  chunk.set(data, 8);
  view.setUint32(8 + data.length, crc32(chunk.subarray(4, 8 + data.length)));
  const afterHeader = 8 + 25; // the signature, then the IHDR chunk (12 + 13 bytes)
  const out = new Uint8Array(png.length + chunk.length);
  out.set(png.subarray(0, afterHeader), 0);
  out.set(chunk, afterHeader);
  out.set(png.subarray(afterHeader), afterHeader + chunk.length);
  return out;
};

/**
 * The base64 forms of `marker` at the three byte offsets a surrounding encoding can put it at: the characters that
 * depend on the marker's bytes only.
 */
const base64Forms = (marker: string): ReadonlyArray<string> => {
  const bytes = new TextEncoder().encode(marker);
  return [0, 1, 2].map((offset) => {
    const padded = new Uint8Array(offset + bytes.length);
    padded.set(bytes, offset);
    const encoded = Base64.encode(padded);
    const start = offset === 0 ? 0 : offset === 1 ? 2 : 3;
    const end = Math.floor((offset + bytes.length) / 3) * 4;
    return encoded.slice(start, end);
  });
};

const capturingLogs = () => {
  const lines: Array<string> = [];
  return { lines, layer: Logger.layer([Logger.map(Logger.formatLogFmt, (line) => void lines.push(line))]) };
};

layer(freshDatabaseLayer("gateway_bedrock_walk"), { timeout: 120_000 })("The walk on Bedrock", (it) => {
  it.effect("REQ-148: at the daily cap the job is handed off; its record holds ModelCallFailed{daily-cap}", () => {
    const bytes = syntheticPng(31);
    const imageId = sha256(bytes);
    const jobId = newJobId();
    const stub = answeringStub();
    return Effect.gen(function* () {
      yield* atDay(1);
      yield* seedSpend({
        jobId: newJobId(),
        microUsd: defaultSettingValues.dailyCapMicroUsd,
        reference: bedrockReference,
      });
      yield* receive({ jobId, bytes, item: stubItem, policyVersionId: stubPolicyVersion.policyVersionId });
      const { end } = yield* walkEnd(walk, jobId);
      assert.strictEqual(end, "handed-off");
      assert.strictEqual(stub.requests.length, 0, "Bedrock got no request");
      const stored = yield* storedOfJob(jobId);
      const capped = stored.filter((s) => s.event._tag === "ModelCallFailed");
      assert.isTrue(capped.length > 0);
      for (const s of capped) assert.strictEqual((s.event as { readonly failure: string }).failure, "daily-cap");
      const handedOff = stored.find((s) => s.event._tag === "HandedOff")?.event as
        | { readonly trigger: { readonly _tag: string } }
        | undefined;
      assert.strictEqual(handedOff?.trigger._tag, "CallFailed");
      // The intake on the scripted scoring model paid nothing and passed.
      assert.isTrue(stored.some((s) => s.event._tag === "IntakeChecked"));
    }).pipe(
      Effect.provide(
        engineFor(
          walk,
          servicesOn({
            mode: "simulation",
            scoring: stubModels.scoring,
            providers: bedrockOver(stub),
            rows: [scoringRow(imageId, jobId)],
          }),
        ),
      ),
    );
  });

  it.effect("REQ-342: the image's marker stays in record.images and the provider's request only", () => {
    const MARKER = `PLANTED-bedrock-walk-marker-${Bun.randomUUIDv7().slice(-12)}`;
    const bytes = pngWithText(32, MARKER);
    const imageId = sha256(bytes);
    const jobId = newJobId();
    const stub = answeringStub();
    const tracing = recordingTracing(true);
    const logs = capturingLogs();
    return Effect.gen(function* () {
      yield* atDay(2);
      yield* receive({ jobId, bytes, item: stubItem, policyVersionId: stubPolicyVersion.policyVersionId });
      const { polled, exit } = yield* runWalk(walk, jobId);
      // What a caller would log of the outcome: the poll result, and the Cause of a failed execution.
      yield* Effect.logWarning("walk ended", polled);
      if (Exit.isFailure(exit)) yield* Effect.logError("walk failed", exit.cause);
      assert.isTrue(Exit.isSuccess(exit));
      assert.isTrue(stub.requests.length > 0, "the walk reached Bedrock");

      const sql = yield* SqlClient;
      const tables = yield* sql<{ readonly schema: string; readonly name: string }>`
        SELECT table_schema AS schema, table_name AS name FROM information_schema.tables
        WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema')`;
      assert.isTrue(tables.some((t) => t.schema === "record" && t.name === "images"));
      const dumps: Array<string> = [];
      let imagesDump = "";
      for (const table of tables) {
        const rows = yield* sql.unsafe<{ readonly dump: string | null }>(
          `SELECT string_agg(t::text, E'\\n') AS dump FROM "${table.schema}"."${table.name}" t`,
        );
        const dump = rows[0]?.dump ?? "";
        if (table.schema === "record" && table.name === "images") imagesDump = dump;
        else dumps.push(`${table.schema}.${table.name}\n${dump}`);
      }
      const hex = Buffer.from(MARKER).toString("hex");
      // Controls: the stored image and the provider's request hold the marker.
      expect(imagesDump).toContain(hex);
      const sent = stub.requests.flatMap((request) => imageBlocksOf(request));
      assert.isTrue(sent.length > 0);
      for (const image of sent) {
        expect(Buffer.from(image.source.bytes, "base64").toString("latin1")).toContain(MARKER);
        assert.strictEqual(sha256OfBase64(image.source.bytes), imageId);
      }
      // The base64 forms are right: the request's base64 holds one of them (the marker's own alignment).
      const forms64 = base64Forms(MARKER);
      for (const image of sent) {
        assert.isTrue(
          forms64.some((form) => image.source.bytes.includes(form)),
          "a base64 form of the marker is in the request",
        );
      }

      const spans = tracing.exported();
      assert.isTrue(
        spans.some((span) => span.name === "gateway.call"),
        "the gateway's span was exported",
      );
      assert.isTrue(logs.lines.length > 0, "a log line was captured");
      const sinks = [
        ...dumps,
        JSON.stringify(polled),
        spans.map(everythingTheExporterShips).join("\n"),
        logs.lines.join("\n"),
      ];
      const forms = [MARKER, hex, Base64.encode(bytes), ...base64Forms(MARKER)];
      for (const sink of sinks) for (const form of forms) expect(sink).not.toContain(form);
    }).pipe(
      Effect.provide(
        engineFor(
          walk,
          servicesOn({
            mode: "simulation",
            scoring: stubModels.scoring,
            providers: bedrockOver(stub),
            rows: [scoringRow(imageId, jobId)],
          }),
        ).pipe(Layer.provideMerge(Layer.mergeAll(tracing.layer, logs.layer))),
      ),
    );
  });

  it.effect("REQ-337: Bedrock's extraction and TypeSafe's scoring requests carry the image id's bytes", () => {
    const bytes = syntheticPng(33);
    const imageId = sha256(bytes);
    const jobId = newJobId();
    const stub = answeringStub();
    return Effect.gen(function* () {
      yield* atDay(3);
      const endpoint = yield* stubEndpoint(answerAll(true));
      const providers: ProviderOverrides = {
        ...bedrockOver(stub),
        typesafe: Effect.succeed(
          typeSafeDecisions({ apiUrl: endpoint.url, apiKey: Redacted.make("test-only-not-a-key") }),
        ),
      };
      const { end } = yield* Effect.gen(function* () {
        yield* receive({ jobId, bytes, item: stubItem, policyVersionId: stubPolicyVersion.policyVersionId });
        return yield* walkEnd(walk, jobId);
      }).pipe(
        Effect.provide(
          engineFor(
            walk,
            servicesOn({ mode: "live", scoring: { provider: "typesafe", modelId: "test-jev" }, providers }),
          ),
        ),
      );
      assert.strictEqual(end, "decided");

      const extractions = stub.requests.filter((request) => objectOf(request) === "StubReading");
      assert.isTrue(extractions.length > 0, "an extraction went to Bedrock");
      for (const request of extractions) {
        const images = imageBlocksOf(request);
        assert.strictEqual(images.length, 1);
        assert.strictEqual(sha256OfBase64(images[0]?.source.bytes ?? ""), imageId);
      }
      const scored = endpoint.seen.filter((seen) => Object.keys(seen.body.assets ?? {}).length > 0);
      assert.isTrue(scored.length > 0, "a scoring call went to TypeSafe");
      for (const seen of scored) {
        for (const asset of Object.values(seen.body.assets ?? {})) {
          assert.strictEqual(sha256OfBase64(asset.data_base64), imageId);
        }
      }
    });
  });
});
