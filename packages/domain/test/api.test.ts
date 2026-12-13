import { assert, describe, expect, expectTypeOf, it, layer } from "@effect/vitest";
import { Context, Effect, FileSystem, Layer, Sink } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { HttpApi, HttpApiBuilder, type HttpApiEndpoint, HttpApiSchema, HttpApiTest } from "effect/http-api";
import {
  type ApiOf,
  apiOf,
  authGroup,
  decisionGroupOf,
  handOffGroup,
  ImageBody,
  inboxGroupOf,
  recordExportGroupOf,
} from "../src/api/api.js";
import { Roles } from "../src/api/roles.js";
import { CurrentPrincipal, type Principal, Session } from "../src/api/session.js";
import { ImageId, JobId, QuestionId, UserId } from "../src/ids.js";
import type { humanVerdictOf, operatorChangeOf, policyVersionOf } from "../src/messages/in/index.js";
import type { Question } from "../src/messages/in/question.js";
import type { decisionOf } from "../src/messages/out/decision.js";
import type { HandOff } from "../src/messages/out/handOff.js";
import { otherPack, testPack } from "./fixtures/testPack.js";
import { SHA256, UUID7, UUID7_B } from "./helpers.js";

const api = apiOf(testPack);
type Api = ApiOf<typeof testPack>;

interface Reflected {
  readonly group: string;
  readonly name: string;
  readonly method: string;
  readonly path: string;
  readonly roles: ReadonlyArray<string> | undefined;
  readonly endpoint: HttpApiEndpoint.Top;
}

const reflected = (): ReadonlyArray<Reflected> => {
  const out: Array<Reflected> = [];
  HttpApi.reflect(api, {
    onGroup: () => {},
    onEndpoint: ({ group, endpoint, mergedAnnotations }) => {
      out.push({
        group: group.identifier,
        name: endpoint.identifier,
        method: endpoint.method,
        path: endpoint.path,
        roles: Context.getOrUndefined(mergedAnnotations, Roles),
        endpoint,
      });
    },
  });
  return out;
};

const find = (group: string, name: string): Reflected => {
  const found = reflected().find((e) => e.group === group && e.name === name);
  if (found === undefined) throw new Error(`no endpoint ${group}.${name}`);
  return found;
};

describe("the API's shape (REQ-029)", () => {
  it("holds the five in endpoints in inbox, all POST", () => {
    const inbox = reflected().filter((e) => e.group === "inbox");
    expect(inbox.map((e) => e.name).sort()).toEqual(
      ["humanVerdict", "job", "operatorChange", "policyVersion", "question"].sort(),
    );
    expect(inbox.every((e) => e.method === "POST")).toBe(true);
  });

  it("holds one read group per out message, GET only", () => {
    const groups = new Set(reflected().map((e) => e.group));
    expect([...groups].sort()).toEqual(["auth", "decision", "handOff", "inbox", "recordExport"]);
    for (const group of ["decision", "handOff", "recordExport"]) {
      const endpoints = reflected().filter((e) => e.group === group);
      expect(endpoints.length, group).toBeGreaterThan(0);
      expect(
        endpoints.filter((e) => e.method !== "GET").map((e) => `${group}.${e.name}`),
        group,
      ).toEqual([]);
    }
    expect(
      reflected()
        .filter((e) => e.group === "recordExport")
        .map((e) => e.name)
        .sort(),
    ).toEqual(
      [
        "answer",
        "cost",
        "drill",
        "energy",
        "evals",
        "financeQueue",
        "image",
        "jobs",
        "memory",
        "session",
        "settingsLog",
        "trace",
        "updates",
      ].sort(),
    );
  });

  it("names non-empty roles on every endpoint of inbox and the three read groups", () => {
    const lacking = reflected()
      .filter((e) => ["inbox", "decision", "handOff", "recordExport"].includes(e.group))
      .filter((e) => e.roles === undefined || e.roles.length === 0)
      .map((e) => `${e.group}.${e.name}`);
    expect(lacking).toEqual([]);
  });

  it("runs every endpoint but sign-in and sign-in by invite behind Session", () => {
    const open = reflected()
      .filter((e) => !e.endpoint.middlewares.has(Session))
      .map((e) => `${e.group}.${e.name}`);
    expect(open).toEqual(["auth.signIn", "auth.invite"]);
    expect(find("auth", "signOut").roles).toEqual(["employee", "finance", "operator"]);
  });

  it("keeps the finance role off the question endpoint (AD-21)", () => {
    expect(find("inbox", "question").roles).toEqual(["employee", "operator"]);
    expect(find("recordExport", "financeQueue").roles).toEqual(["finance"]);
  });

  it("serves the update stream as SSE, ids only, and has no WebSocket", () => {
    const updates = find("recordExport", "updates").endpoint;
    expect([...updates.success].some((schema) => (schema as { readonly _tag?: unknown })._tag === "StreamSse")).toBe(
      true,
    );
    const upgrades = reflected().filter((e) =>
      [...e.endpoint.success].some((schema) => "~effect/http-api/HttpApiSchema/Upgrade" in schema),
    );
    expect(upgrades).toEqual([]);
  });
});

describe("paths sit under /api (plan amendment)", () => {
  it("starts every path with /api/", () => {
    const outside = reflected()
      .filter((e) => !e.path.startsWith("/api/"))
      .map((e) => `${e.group}.${e.name} ${e.path}`);
    expect(outside).toEqual([]);
  });

  it("uses the agreed paths", () => {
    const paths = Object.fromEntries(reflected().map((e) => [`${e.group}.${e.name}`, `${e.method} ${e.path}`]));
    expect(paths).toEqual({
      "auth.signIn": "POST /api/auth/sign-in",
      "auth.invite": "POST /api/auth/invite",
      "auth.signOut": "POST /api/auth/sign-out",
      "inbox.job": "POST /api/inbox/job",
      "inbox.humanVerdict": "POST /api/inbox/human-verdict",
      "inbox.policyVersion": "POST /api/inbox/policy-version",
      "inbox.question": "POST /api/inbox/question",
      "inbox.operatorChange": "POST /api/inbox/operator-change",
      "decision.get": "GET /api/decisions/:jobId",
      "handOff.get": "GET /api/hand-offs/:jobId",
      "recordExport.jobs": "GET /api/exports/jobs",
      "recordExport.trace": "GET /api/exports/trace/:jobId",
      "recordExport.financeQueue": "GET /api/exports/finance-queue",
      "recordExport.energy": "GET /api/exports/energy",
      "recordExport.cost": "GET /api/exports/cost",
      "recordExport.evals": "GET /api/exports/evals",
      "recordExport.settingsLog": "GET /api/exports/settings-log",
      "recordExport.memory": "GET /api/exports/memory",
      "recordExport.drill": "GET /api/exports/drill",
      "recordExport.session": "GET /api/exports/session",
      "recordExport.updates": "GET /api/exports/updates",
      "recordExport.answer": "GET /api/exports/answers/:questionId",
      "recordExport.image": "GET /api/exports/images/:imageId",
    });
  });
});

describe("the image in the API (REQ-347)", () => {
  it("takes the job's image as a multipart upload with one file part", () => {
    const job = find("inbox", "job").endpoint;
    const payloads = [...job.payload.values()];
    expect(payloads).toHaveLength(1);
    expect(payloads[0]?.encoding._tag).toBe("Multipart");
    const [schema] = payloads[0]?.schemas ?? [];
    const ast = schema?.ast;
    expect(ast?._tag).toBe("Objects");
    if (ast?._tag === "Objects") expect(ast.propertySignatures.map((p) => String(p.name))).toEqual(["image"]);
  });

  it("returns an image by id on one GET endpoint for the three roles", () => {
    const image = find("recordExport", "image");
    expect(image.method).toBe("GET");
    expect(image.path).toBe("/api/exports/images/:imageId");
    expect(image.roles).toEqual(["employee", "finance", "operator"]);
    const success = [...image.endpoint.success][0];
    expect(success !== undefined && HttpApiSchema.isWithHeaders(success)).toBe(true);
    expect(HttpApiSchema.getResponseEncodingSchema(ImageBody)._tag).toBe("Uint8Array");
  });
});

describe("the generic constructor (REQ-367)", () => {
  it("types each inbox payload by the pack's Schemas", () => {
    type Endpoints = Api["groups"]["inbox"]["endpoints"];
    expectTypeOf<Endpoints["humanVerdict"]["~Payload"]["Type"]>().toEqualTypeOf<
      ReturnType<typeof humanVerdictOf<typeof testPack>>["Type"]
    >();
    expectTypeOf<Endpoints["policyVersion"]["~Payload"]["Type"]>().toEqualTypeOf<
      ReturnType<typeof policyVersionOf<typeof testPack>>["Type"]
    >();
    expectTypeOf<Endpoints["operatorChange"]["~Payload"]["Type"]>().toEqualTypeOf<
      ReturnType<typeof operatorChangeOf<typeof testPack>>["Type"]
    >();
    expectTypeOf<Endpoints["question"]["~Payload"]["Type"]>().toEqualTypeOf<Question>();
    type Read = Api["groups"]["decision"]["endpoints"]["get"]["~Success"]["Type"];
    expectTypeOf<Read>().toEqualTypeOf<ReturnType<typeof decisionOf<typeof testPack>>["Type"]>();
    expectTypeOf<Api["groups"]["handOff"]["endpoints"]["get"]["~Success"]["Type"]>().toEqualTypeOf<HandOff>();
  });

  it("refuses a pack whose item is not an image (type level)", () => {
    // Positive control: the image pack builds.
    expect(apiOf(testPack).identifier).toBe("kernel");
    // @ts-expect-error otherPack's item is text, not an image
    apiOf(otherPack);
  });

  it("exports each group constructor so a test can rebuild the API", () => {
    const rebuilt = HttpApi.make("kernel")
      .add(authGroup)
      .add(inboxGroupOf(testPack))
      .add(decisionGroupOf(testPack))
      .add(handOffGroup)
      .add(recordExportGroupOf(testPack));
    expect(Object.keys(rebuilt.groups).sort()).toEqual(Object.keys(api.groups).sort());
  });
});

// ── Round trip: a multipart Job and a JSON Question reach stub handlers ─────────────────────────────────────────────

/** An in-memory file system: just enough for the multipart parser to persist an upload. */
const files = new Map<string, Uint8Array>();
const append = (path: string) => (chunk: Uint8Array) =>
  Effect.sync(() => {
    const before = files.get(path) ?? new Uint8Array();
    const after = new Uint8Array(before.length + chunk.length);
    after.set(before);
    after.set(chunk, before.length);
    files.set(path, after);
  });
const MemoryFileSystem = FileSystem.layerNoop({
  makeTempDirectoryScoped: () => Effect.succeed("/memory"),
  sink: (path) => Sink.forEach(append(path)),
  readFile: (path) => Effect.succeed(files.get(path) ?? new Uint8Array()),
});

const principal: Principal = { userId: UserId.make(UUID7), role: "employee" };
const SessionStub = Layer.succeed(Session)((httpEffect) =>
  Effect.provideService(httpEffect, CurrentPrincipal, principal),
);

/** A one-pixel PNG. */
const PNG = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="),
  (c) => c.charCodeAt(0),
);

const received: Array<unknown> = [];
const jobId = JobId.make(UUID7_B);
const questionId = QuestionId.make(UUID7_B);
const imageId = ImageId.make(SHA256);

const InboxHandlers = HttpApiBuilder.group(api, "inbox", (handlers) =>
  handlers
    .handle("job", ({ payload }) =>
      Effect.gen(function* () {
        const principalSeen = yield* CurrentPrincipal;
        const fs = yield* FileSystem.FileSystem;
        const bytes = yield* Effect.orDie(fs.readFile(payload.image.path));
        received.push({ job: payload.image.contentType, bytes: bytes.length, by: principalSeen.role });
        return { jobId };
      }),
    )
    .handle("question", ({ payload }) =>
      Effect.sync(() => {
        received.push({ question: payload.text });
        return { questionId };
      }),
    )
    .handle("humanVerdict", () => Effect.void)
    .handle("policyVersion", () => Effect.void)
    .handle("operatorChange", () => Effect.void),
);

/** The multipart parser asks for a file system per request. */
const InboxStub = InboxHandlers.pipe(HttpRouter.provideRequest(MemoryFileSystem));

const ExportStub = HttpApiBuilder.group(api, "recordExport", (handlers) =>
  handlers
    .handle("image", () =>
      Effect.succeed(HttpApiSchema.withHeaders({ body: PNG, headers: { "content-type": "image/png" as const } })),
    )
    .handle("jobs", () => Effect.die("unused"))
    .handle("trace", () => Effect.die("unused"))
    .handle("financeQueue", () => Effect.die("unused"))
    .handle("energy", () => Effect.die("unused"))
    .handle("cost", () => Effect.die("unused"))
    .handle("evals", () => Effect.die("unused"))
    .handle("settingsLog", () => Effect.die("unused"))
    .handle("memory", () => Effect.die("unused"))
    .handle("drill", () => Effect.die("unused"))
    .handle("session", () => Effect.die("unused"))
    .handle("updates", () => Effect.die("unused"))
    .handle("answer", () => Effect.die("unused")),
);

// The middleware is provided with `provideMerge`: building the routes also resolves it (ai-docs 20_testing.ts).
const TestLayer = Layer.mergeAll(InboxStub, ExportStub).pipe(
  Layer.provideMerge(SessionStub),
  Layer.provideMerge(Layer.mergeAll(HttpServer.layerServices, MemoryFileSystem)),
);

const AuthStub = HttpApiBuilder.group(api, "auth", (handlers) =>
  handlers
    .handle("signIn", () => Effect.die("unused"))
    .handle("invite", () => Effect.die("unused"))
    .handle("signOut", () => Effect.die("unused")),
);
const DecisionStub = HttpApiBuilder.group(api, "decision", (handlers) =>
  handlers.handle("get", () => Effect.die("unused")),
);
const HandOffStub = HttpApiBuilder.group(api, "handOff", (handlers) =>
  handlers.handle("get", () => Effect.die("unused")),
);

describe("a round trip through a web handler (REQ-367)", () => {
  it("a multipart Job from a real Request reaches the stub handler; the image read keeps its media type", async () => {
    // The in-memory client of HttpApiTest sends a FormData body without a content-type header, so the server takes it
    // for JSON and answers 415. A web Request sets `multipart/form-data` with its boundary, as a browser does.
    const routes = HttpApiBuilder.layer(api).pipe(
      Layer.provide([AuthStub, InboxStub, DecisionStub, HandOffStub, ExportStub]),
      Layer.provide(SessionStub),
      Layer.provide(Layer.mergeAll(HttpServer.layerServices, MemoryFileSystem)),
    );
    const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
    try {
      received.length = 0;
      const form = new FormData();
      form.append("image", new Blob([PNG], { type: "image/png" }), "photo.png");
      const response = await handler(new Request("http://localhost/api/inbox/job", { method: "POST", body: form }));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ jobId });
      expect(received).toEqual([{ job: "image/png", bytes: PNG.length, by: "employee" }]);
      const image = await handler(new Request(`http://localhost/api/exports/images/${imageId}`));
      expect(image.status).toBe(200);
      expect(image.headers.get("content-type")).toBe("image/png");
      expect([...new Uint8Array(await image.arrayBuffer())]).toEqual([...PNG]);
    } finally {
      await dispose();
    }
  });
});

layer(TestLayer)("a round trip through the typed client (REQ-367)", (it) => {
  it.effect("a JSON Question reaches the stub handler", () =>
    Effect.gen(function* () {
      received.length = 0;
      const client = yield* HttpApiTest.groups(api, ["inbox", "recordExport"]);
      const question = yield* client.inbox.question({ payload: { _tag: "Question", text: "How many?" } });
      assert.strictEqual(question.questionId, questionId);
      expect(received).toEqual([{ question: "How many?" }]);
    }),
  );

  it.effect("the image read returns the bytes with their media type", () =>
    Effect.gen(function* () {
      const client = yield* HttpApiTest.groups(api, ["inbox", "recordExport"]);
      const image = yield* client.recordExport.image({ params: { imageId } });
      expect(image.headers["content-type"]).toBe("image/png");
      expect([...image.body]).toEqual([...PNG]);
    }),
  );
});
