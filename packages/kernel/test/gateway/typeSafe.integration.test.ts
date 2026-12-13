/**
 * The TypeSafe provider through `Gateway.score` in live mode (story 28, REQ-279, REQ-337, REQ-338, INV-7, INV-25),
 * against a local stub of TypeSafe's System One endpoint. The stub records each request's headers and JSON body and
 * answers in TypeSafe's wire shape. The endpoint and a fake key reach the provider through a `ConfigProvider`, as the
 * environment would hand them to `@kernel/config`; the model id comes from the scoring setting.
 */
import { assert, layer } from "@effect/vitest";
import { type ImageId, JobId, PriceListVersionId } from "@kernel/domain/ids";
import type { ModelReference } from "@kernel/domain/vocabulary";
import { WorkingDay } from "@kernel/domain/vocabulary";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { ProviderUnavailable, ScoringFailed } from "@kernel/kernel/gateway/errors";
import { Gateway, gatewayOf } from "@kernel/kernel/gateway/Gateway";
import { type PriceList, PriceLists } from "@kernel/kernel/gateway/priceList";
import { packLayer } from "@kernel/kernel/pack";
import { Record, recordOf } from "@kernel/kernel/record/Record";
import { Settings } from "@kernel/kernel/settings/Settings";
import { defaultSettingValues } from "@kernel/kernel/settings/SettingValues";
import { categoryDefinition, fieldCheckDefinition, imageOf, intakeDefinition } from "@kernel/kernel/workflows/scoring";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { stubBundleVersion, stubModels, stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { ConfigProvider, Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { capturingProvider } from "./doubles.js";
import { syntheticPng } from "./fixtures/syntheticPng.js";
import { answerAll, failWith, stubEndpoint, type WireRequest } from "./typeSafeStub.js";

type Stub = typeof stubPack;

const FAKE_KEY = "test-only-not-a-key";
const scoringReference: ModelReference = { provider: "typesafe", modelId: "test-jev" };

const priceListVersionId = PriceListVersionId.make("01937a00-0000-7000-8000-0000000000c8");
const prices: PriceList = {
  priceListVersionId,
  prices: [
    {
      ...scoringReference,
      inputMicroUsdPerMillion: 3_000_000,
      outputMicroUsdPerMillion: 15_000_000,
      maxOutputTokens: 1_000_000,
    },
    {
      provider: "scripted",
      modelId: stubBundleVersion.bundle.model.modelId,
      inputMicroUsdPerMillion: 3_000_000,
      outputMicroUsdPerMillion: 15_000_000,
      maxOutputTokens: 1_000_000,
    },
  ],
};

/** The environment `@kernel/config` reads, as a provider: the stub's URL and, unless left out, the fake key. */
const withEnv = (env: { readonly [name: string]: string }) =>
  Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })));

const typeSafeEnv = (url: string) => withEnv({ TYPESAFE_BASE_URL: url, TYPESAFE_API_KEY: FAKE_KEY });

// ── The gateway ─────────────────────────────────────────────────────

/** The gateway in `mode` with the scoring setting on `typesafe:test-jev`, over the file's database. */
const gatewayEnv = (a: {
  readonly mode: "live" | "simulation";
  readonly scripted?: ReturnType<typeof capturingProvider>["slot"];
}) => {
  const base = Layer.mergeAll(Calendar.fixed(WorkingDay.make(3)), packLayer(stubPack));
  const services = Layer.mergeAll(
    Record.layer,
    Settings.fixed({
      bundle: stubBundleVersion,
      policy: stubPolicyVersion,
      models: { ...stubModels, scoring: scoringReference },
    }),
    PriceLists.fixed(prices),
  ).pipe(Layer.provideMerge(base));
  return Gateway.layer({ mode: a.mode, ...(a.scripted === undefined ? {} : { scripted: a.scripted }) }).pipe(
    Layer.provideMerge(services),
  );
};

const record = recordOf<Stub>();
const gateway = gatewayOf<Stub>();

const newJobId = () => JobId.make(Bun.randomUUIDv7());
const jobSubject = (jobId: JobId) => ({ _tag: "Job" as const, jobId });

const sha256 = (bytes: Uint8Array): ImageId => new Bun.CryptoHasher("sha256").update(bytes).digest("hex") as ImageId;

const storePng = (seed: number) =>
  Effect.gen(function* () {
    const bytes = syntheticPng(seed);
    const imageId = yield* Effect.flatMap(record, (r) => r.storeImage(bytes, "image/png"));
    assert.strictEqual(imageId, sha256(bytes));
    return { bytes, imageId };
  });

const eventsOfJob = (jobId: JobId) =>
  Effect.flatMap(record, (r) => Effect.map(r.eventsOfJob(jobId), (stored) => stored.map((s) => s.event)));

/** The walk's intake request (story 16's definition and image input). */
const intakeRequest = (jobId: JobId, imageId: ImageId) => ({
  subject: jobSubject(jobId),
  step: "intake",
  purpose: "live" as const,
  definition: intakeDefinition,
  images: [imageId],
  input: (images: Parameters<typeof imageOf>[0]) => ({ image: imageOf(images) }),
});

/** The stub's request with every asset's bytes left out: what must hold no URL. */
const withoutAssetData = (body: WireRequest): string =>
  JSON.stringify({
    ...body,
    assets: Object.fromEntries(
      Object.entries(body.assets ?? {}).map(([ref, asset]) => [ref, { ...asset, data_base64: "<bytes>" }]),
    ),
  });

/** The image a request carries: the asset its `state.image` reference names. */
const assetOf = (body: WireRequest) => {
  const reference = body.state.image;
  assert.isString(reference);
  const asset = reference === undefined ? undefined : body.assets?.[reference];
  assert.isDefined(asset);
  return asset;
};

const clockState = TestClock.testClockWith((clock) => Effect.sync(() => clock.stateUnsafe()));
const livePause = TestClock.withLive(Effect.sleep("5 millis"));

/**
 * Drives a forked scoring call through its backoffs: whenever a sleep due within 10 s is pending, the test clock moves
 * to it; the call's 20 s timeout is never reached. Returns the backoffs passed, in milliseconds.
 */
const driveBackoffs = <A, E>(fiber: Fiber.Fiber<A, E>) =>
  Effect.gen(function* () {
    const passed: Array<number> = [];
    for (let i = 0; i < 4_000; i++) {
      if (fiber.pollUnsafe() !== undefined) return passed;
      const { timestamp, sleeps } = yield* clockState;
      const backoff = sleeps.find(([due]) => due - timestamp <= 10_000);
      if (backoff !== undefined) {
        passed.push(backoff[0] - timestamp);
        yield* TestClock.adjust(backoff[0] - timestamp);
      } else {
        yield* livePause;
      }
    }
    return assert.fail("the scoring call did not finish");
  });

const sha256OfBase64 = (data: string): string => sha256(new Uint8Array(Buffer.from(data, "base64")));

layer(freshDatabaseLayer("gateway_typesafe"), { timeout: 120_000 })("Gateway through TypeSafe", (it) => {
  it.effect("REQ-279: intake returns the typed probability, metered, with no run event", () => {
    const jobId = newJobId();
    return Effect.gen(function* () {
      const stub = yield* stubEndpoint(answerAll(true));
      const { imageId } = yield* storePng(1);
      const result = yield* Effect.flatMap(gateway, (g) => g.score(intakeRequest(jobId, imageId))).pipe(
        typeSafeEnv(stub.url),
      );
      assert.strictEqual(result.answers.legible.probability, 0.93);

      // The wire request: POST /systemone, the bearer token and the images header, the walk's key only.
      assert.strictEqual(stub.seen.length, 1);
      const [request] = stub.seen;
      if (request === undefined) return;
      assert.strictEqual(request.method, "POST");
      assert.strictEqual(request.path, "/v1/systemone");
      assert.strictEqual(request.headers.authorization, `Bearer ${FAKE_KEY}`);
      assert.strictEqual(request.headers["typesafe-danger-zone-images"], "true");
      assert.strictEqual(request.body.model, "test-jev");
      assert.deepStrictEqual(Object.keys(request.body.questions), ["legible"]);
      assert.strictEqual(request.body.questions.legible?.type, "noul");

      const stored = yield* eventsOfJob(jobId);
      assert.deepStrictEqual(
        stored.map((e) => e._tag),
        ["ModelCallStarted", "ModelCallMetered"],
      );
      const [started, metered] = stored;
      assert.isTrue(started?._tag === "ModelCallStarted" && started.scoring && started.callId === result.callId);
      assert.deepStrictEqual(started?._tag === "ModelCallStarted" ? started.model : undefined, scoringReference);
      assert.deepStrictEqual(metered, {
        _tag: "ModelCallMetered",
        callId: result.callId,
        purpose: "live",
        inputTokens: { value: 1234, label: "reported", source: "provider" },
        outputTokens: { value: 567, label: "reported", source: "provider" },
        cost: { microUsd: 12207, label: "converted", priceListVersionId },
        providerReported: true,
      });
    }).pipe(Effect.provide(gatewayEnv({ mode: "live" })));
  });

  it.effect("REQ-279, REQ-602: the walk's category and field check answer a label and two probabilities", () => {
    const jobId = newJobId();
    const scored = stubPack.scoredValues({ topic: "books", size: 3 });
    return Effect.gen(function* () {
      const stub = yield* stubEndpoint(answerAll(true));
      const { imageId } = yield* storePng(2);
      const g = yield* gateway;
      const category = yield* g
        .score({
          subject: jobSubject(jobId),
          step: "kind",
          purpose: "live",
          definition: categoryDefinition(stubPack.categories),
          images: [imageId],
          input: (images) => ({ image: imageOf(images) }),
        })
        .pipe(typeSafeEnv(stub.url));
      assert.strictEqual(category.answers.category.label, "plain");
      // The 0.99-sum distribution passes the library's validation, rescaled to sum to 1.
      const probabilities = category.answers.category.probabilities;
      assert.closeTo((probabilities.plain ?? 0) + (probabilities.special ?? 0), 1, 1e-9);

      const values = scored.map((value) => ({ field: value.field, text: value.text }));
      const fields = yield* g
        .score({
          subject: jobSubject(jobId),
          step: "field-check/student",
          purpose: "live",
          definition: fieldCheckDefinition(scored),
          images: [imageId],
          input: (images) => ({ image: imageOf(images), values }),
        })
        .pipe(typeSafeEnv(stub.url));
      for (const value of scored) assert.strictEqual(fields.answers[value.field]?.probability, 0.93);

      // The decision keys are exactly the walk's: `category`, then the pack's scored field names.
      const [kindRequest, fieldRequest] = stub.seen;
      assert.deepStrictEqual(Object.keys(kindRequest?.body.questions ?? {}), ["category"]);
      assert.strictEqual(kindRequest?.body.questions.category?.type, "choice");
      assert.deepStrictEqual(
        Object.keys(fieldRequest?.body.questions ?? {}),
        scored.map((value) => value.field),
      );
      assert.deepStrictEqual(fieldRequest?.body.state.values, values);

      // REQ-602: each question's instructions are the pack's statement for that field, unchanged, under its name.
      for (const value of scored) {
        assert.notStrictEqual(value.statement, value.text);
        const question = fieldRequest?.body.questions[value.field] as { readonly instructions?: unknown } | undefined;
        assert.strictEqual(question?.instructions, value.statement);
      }

      // REQ-603: the record holds no word of a statement.
      const stored = yield* eventsOfJob(jobId);
      assert.deepStrictEqual(
        stored.map((e) => e._tag),
        ["ModelCallStarted", "ModelCallMetered", "ModelCallStarted", "ModelCallMetered"],
      );
      const recorded = JSON.stringify(stored);
      for (const value of scored) assert.notInclude(recorded, value.statement);
    }).pipe(Effect.provide(gatewayEnv({ mode: "live" })));
  });

  it.effect("REQ-279: an answer without usage is metered as not provider-reported", () => {
    const jobId = newJobId();
    return Effect.gen(function* () {
      const stub = yield* stubEndpoint(answerAll(false));
      const { imageId } = yield* storePng(3);
      const result = yield* Effect.flatMap(gateway, (g) => g.score(intakeRequest(jobId, imageId))).pipe(
        typeSafeEnv(stub.url),
      );
      const metered = (yield* eventsOfJob(jobId)).find((e) => e._tag === "ModelCallMetered");
      assert.deepStrictEqual(metered, {
        _tag: "ModelCallMetered",
        callId: result.callId,
        purpose: "live",
        providerReported: false,
      });
    }).pipe(Effect.provide(gatewayEnv({ mode: "live" })));
  });

  for (const status of [500, 429]) {
    it.effect(`REQ-279: a ${status} is ScoringFailed, one transient ModelCallFailed per attempt`, () => {
      const jobId = newJobId();
      return Effect.gen(function* () {
        const stub = yield* stubEndpoint(failWith(status));
        const { imageId } = yield* storePng(10 + status);
        const fiber = yield* Effect.forkChild(
          Effect.flip(
            Effect.flatMap(gateway, (g) => g.score(intakeRequest(jobId, imageId))).pipe(typeSafeEnv(stub.url)),
          ),
        );
        // The settings' retries, each after its backoff on the test clock.
        assert.deepStrictEqual(yield* driveBackoffs(fiber), [1_000, 2_000]);
        const error = yield* Fiber.join(fiber);
        assert.instanceOf(error, ScoringFailed);
        assert.deepStrictEqual(Object.keys(error), ["_tag"]);
        assert.strictEqual(stub.seen.length, defaultSettingValues.transientRetries + 1);
        const stored = yield* eventsOfJob(jobId);
        assert.deepStrictEqual(
          stored.map((e) => e._tag),
          [
            "ModelCallStarted",
            "ModelCallFailed",
            "ModelCallStarted",
            "ModelCallFailed",
            "ModelCallStarted",
            "ModelCallFailed",
          ],
        );
        for (const event of stored) {
          if (event._tag === "ModelCallFailed") assert.strictEqual(event.failure, "transient");
        }
      }).pipe(Effect.provide(gatewayEnv({ mode: "live" })));
    });
  }

  it.effect("REQ-279: with no key the provider is unavailable and nothing is recorded or sent", () => {
    const jobId = newJobId();
    return Effect.gen(function* () {
      const stub = yield* stubEndpoint(answerAll(true));
      const { imageId } = yield* storePng(4);
      const error = yield* Effect.flip(
        Effect.flatMap(gateway, (g) => g.score(intakeRequest(jobId, imageId))).pipe(
          withEnv({ TYPESAFE_BASE_URL: stub.url }),
        ),
      );
      assert.instanceOf(error, ProviderUnavailable);
      assert.deepStrictEqual(yield* eventsOfJob(jobId), []);
      assert.strictEqual(stub.seen.length, 0);
    }).pipe(Effect.provide(gatewayEnv({ mode: "live" })));
  });

  it.effect("REQ-337: the extraction call's file part and the scoring call's asset carry the image id's bytes", () => {
    const jobId = newJobId();
    const double = capturingProvider();
    return Effect.gen(function* () {
      const stub = yield* stubEndpoint(answerAll(true));
      const { bytes, imageId } = yield* storePng(5);
      // Extraction through a capturing double (the student's reference is scripted, so a simulation gateway).
      yield* Effect.flatMap(gateway, (g) =>
        g.run({
          identity: "extraction",
          input: { jobId, imageId, budgetLimit: 50_000 },
          images: [imageId],
          level: "student",
          purpose: "live",
          subject: jobSubject(jobId),
          step: "extract/student",
        }),
      ).pipe(Effect.provide(gatewayEnv({ mode: "simulation", scripted: double.slot })));
      const files = (double.captured.language[0]?.prompt.content ?? [])
        .flatMap((message) => (message.role === "user" ? message.content : []))
        .filter((part) => part.type === "file");
      assert.strictEqual(files.length, 1);
      const file = files[0];
      assert.isTrue(file?.type === "file" && file.data instanceof Uint8Array);
      if (file?.type !== "file" || !(file.data instanceof Uint8Array)) return;
      assert.strictEqual(file.mediaType, "image/png");
      assert.strictEqual(sha256(file.data), imageId);

      // Scoring through the stub.
      yield* Effect.flatMap(gateway, (g) => g.score(intakeRequest(jobId, imageId))).pipe(typeSafeEnv(stub.url));
      const asset = assetOf(stub.seen[0]?.body as WireRequest);
      assert.strictEqual(sha256OfBase64(asset.data_base64), imageId);
      // Not resized or re-encoded: the decoded bytes are the stored bytes, byte for byte.
      assert.deepStrictEqual(Array.from(Buffer.from(asset.data_base64, "base64")), Array.from(bytes));
    }).pipe(Effect.provide(gatewayEnv({ mode: "live" })));
  });

  it.effect("REQ-338: the scoring request carries the bytes with their format, and no URL anywhere", () => {
    const jobId = newJobId();
    return Effect.gen(function* () {
      const stub = yield* stubEndpoint(answerAll(true));
      const { imageId } = yield* storePng(6);
      yield* Effect.flatMap(gateway, (g) => g.score(intakeRequest(jobId, imageId))).pipe(typeSafeEnv(stub.url));
      const body = stub.seen[0]?.body as WireRequest;
      const asset = assetOf(body);
      assert.deepStrictEqual(Object.keys(body.assets ?? {}), [body.state.image]);
      assert.strictEqual(asset.type, "image");
      assert.strictEqual(asset.format, "png");
      assert.match(asset.data_base64, /^[A-Za-z0-9+/]+=*$/);
      assert.strictEqual(sha256OfBase64(asset.data_base64), imageId);
      const rest = withoutAssetData(body);
      assert.notInclude(rest, "http");
      assert.notInclude(rest, "data:");
    }).pipe(Effect.provide(gatewayEnv({ mode: "live" })));
  });
});
