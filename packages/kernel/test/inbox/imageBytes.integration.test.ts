/**
 * REQ-342 (story 22, AD-22 rule 7, AD-18): image bytes never enter the engine's tables, the record's events, a span
 * or a log. A job whose PNG carries a random marker in a `tEXt` chunk enters through the Inbox on a client of the
 * cluster engine and is walked by a runner in the same process (the arrangement of
 * `packages/durable/test/clusterEngine.integration.test.ts`), over one fresh database, with the stub pack and the
 * scripted provider. Then every row of every `cluster` table and every `record.events` row, cast to text, is searched
 * for the marker raw, in hex and in base64 at the three alignments; and so is every exported span and log line.
 * Positive control: the same search finds the marker in `record.images`.
 */
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { ClusterConfig } from "@kernel/config/ClusterConfig";
import { DbConfig } from "@kernel/config/DbConfig";
import { WorkflowClientLive } from "@kernel/durable/Client";
import { WorkflowRunnerLive } from "@kernel/durable/Runner";
import { Inbox } from "@kernel/kernel/inbox/Inbox";
import { Reviews } from "@kernel/kernel/memory/Reviews";
import { everythingTheExporterShips, recordingTracing } from "@kernel/observability/spans/spanRecorder";
import { dbLayerFor, type FreshDatabase, freshDatabase } from "@kernel/test-utils/freshDatabase";
import { defaultReaders, layer as scriptedLayer } from "@kernel/test-utils/scriptedProvider";
import { stubBundleVersion, stubModels, stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { Duration, Effect, Exit, Layer, Logger, Option, Redacted, Scope } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { servicesFor, sha256 } from "../workflows/support.js";
import { pngWithText } from "./fixtures.js";
import { principalOf, rowFor, walk } from "./support.js";

const RUNNER_PORT = 40_000 + Math.floor(Math.random() * 20_000);
const TIMEOUT = 90_000;

let database: FreshDatabase;

beforeAll(async () => {
  database = await freshDatabase("inbox_image_bytes");
}, 60_000);

afterAll(async () => {
  await database?.drop();
});

const configsFor = (url: string) =>
  Layer.mergeAll(
    Layer.succeed(ClusterConfig, {
      pollIntervalMillis: 100,
      retentionDays: 7,
      poolSize: 4,
      runnerHost: "127.0.0.1",
      runnerPort: RUNNER_PORT,
    }),
    Layer.succeed(DbConfig, { url: Redacted.make(url), poolSize: 2, statementTimeoutMillis: 10_000 }),
  );

/** Every decision request finds the shared ruling. */
const SHARED = "shared-ruling";

/** The kernel's services for the stub pack, with a scripted row for `bytes` and the shared ruling. */
const kernelServices = (bytes: Uint8Array) =>
  servicesFor({
    pack: stubPack,
    bundle: stubBundleVersion,
    policy: stubPolicyVersion,
    models: stubModels,
    slot: scriptedLayer,
    rows: [rowFor(sha256(bytes)), rowFor(sha256(new TextEncoder().encode(SHARED)), SHARED)],
    readers: { ...defaultReaders, key: () => SHARED },
  }).pipe(Layer.provideMerge(dbLayerFor(database.url, 4)));

/** Every row of every table of `schema`, each cast to text. */
const rowsAsText = (schema: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const tables = yield* sql.unsafe<{ name: string }>(
      `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = '${schema}'`,
    );
    const out: Array<string> = [];
    for (const { name } of tables) {
      const rows = yield* sql.unsafe<{ row: string }>(`SELECT t::text AS row FROM "${schema}"."${name}" t`);
      out.push(...rows.map((r) => `${name}: ${r.row}`));
    }
    return { tables: tables.map((t) => t.name), rows: out };
  }).pipe(Effect.provide(dbLayerFor(database.url)), Effect.orDie);

const toHex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

/** The marker as it could appear in text: raw, hex (both cases), and base64 at each of the three alignments. */
const formsOf = (marker: string): ReadonlyArray<string> => {
  const bytes = new TextEncoder().encode(marker);
  const base64 = [0, 1, 2].map((offset) => {
    const shifted = new Uint8Array(offset + bytes.length);
    shifted.set(bytes, offset);
    const encoded = Buffer.from(shifted).toString("base64");
    // Drop the characters that also encode the leading filler or the trailing partial group.
    return encoded.slice(offset === 0 ? 0 : 4, encoded.length - 4);
  });
  return [marker, toHex(bytes), toHex(bytes).toUpperCase(), ...base64];
};

const found = (texts: ReadonlyArray<string>, forms: ReadonlyArray<string>) =>
  texts.flatMap((text) => forms.filter((form) => text.includes(form)).map((form) => `${form} in ${text.slice(0, 80)}`));

describe("REQ-342: an image's bytes stay in record.images", () => {
  it.live(
    "a planted marker is in record.images only: not in cluster tables, record.events, spans or logs",
    () =>
      Effect.gen(function* () {
        const marker = `marker-${crypto.randomUUID().replaceAll("-", "")}`;
        const bytes = pngWithText(7, marker, 300, 300);
        const forms = formsOf(marker);
        const tracing = recordingTracing(true);
        const logs: Array<string> = [];
        const logger = Logger.layer([Logger.map(Logger.formatLogFmt, (line) => void logs.push(line))]);

        const ended = yield* Effect.gen(function* () {
          const runnerScope = yield* Scope.make();
          yield* Layer.buildWithScope(
            walk.layer.pipe(
              Layer.provide(kernelServices(bytes)),
              Layer.provide(WorkflowRunnerLive),
              Layer.provide(configsFor(database.url)),
              Layer.fresh,
            ),
            runnerScope,
          );
          const client = Inbox.layer(walk.workflow).pipe(
            Layer.provide(Reviews.layer),
            Layer.provide(kernelServices(bytes)),
            // Merged: the test polls through the same client engine.
            Layer.provideMerge(WorkflowClientLive),
            Layer.provide(configsFor(database.url)),
            Layer.fresh,
          );
          const result = yield* Effect.gen(function* () {
            const inbox = yield* Inbox;
            const { jobId } = yield* inbox.accept(
              { _tag: "Job", item: { title: "A book", image: bytes } },
              principalOf("employee"),
            );
            if (jobId === undefined) return yield* Effect.die("no job id");
            const executionId = yield* walk.workflow.executionId({ jobId });
            const deadline = Date.now() + 60_000;
            while (Date.now() < deadline) {
              const polled = yield* walk.workflow.poll(executionId);
              if (Option.isSome(polled) && polled.value._tag === "Complete") return polled.value.exit;
              yield* Effect.sleep(Duration.millis(100));
            }
            return yield* Effect.die("the walk did not finish");
          }).pipe(Effect.provide(client));
          yield* Scope.close(runnerScope, Exit.void);
          // Proves the capturing logger is live in this scope, so an empty search below is not vacuous.
          yield* Effect.logInfo("req-342 sentinel");
          return result;
        }).pipe(Effect.provide(Layer.mergeAll(tracing.layer, logger)));

        expect(Exit.isSuccess(ended) ? ended.value : "failed").toBe("decided");

        // Positive control: the search finds the marker where the bytes are stored.
        const images = yield* rowsAsText("record");
        expect(images.tables).toEqual(expect.arrayContaining(["events", "images"]));
        const imageRows = images.rows.filter((row) => row.startsWith("images: "));
        expect(found(imageRows, forms).length).toBeGreaterThan(0);

        const events = images.rows.filter((row) => row.startsWith("events: "));
        expect(events.length).toBeGreaterThan(10);
        expect(found(events, forms)).toEqual([]);

        const cluster = yield* rowsAsText("cluster");
        expect(cluster.tables.length).toBeGreaterThan(0);
        expect(cluster.rows.length).toBeGreaterThan(0);
        expect(found(cluster.rows, forms)).toEqual([]);

        const spans = tracing.exported();
        const names = new Set(spans.map((span) => span.name));
        // The runner's spans are among them: the execution, the extraction step and the call that carried the image.
        for (const name of [`Workflow/${walk.workflow._tag}.run`, "extract/student", "LanguageModel.generateObject"]) {
          expect(names.has(name), name).toBe(true);
        }
        expect(found(spans.map(everythingTheExporterShips), forms)).toEqual([]);
        expect(logs.some((line) => line.includes("req-342 sentinel"))).toBe(true);
        expect(found(logs, forms)).toEqual([]);
      }),
    TIMEOUT,
  );
});
