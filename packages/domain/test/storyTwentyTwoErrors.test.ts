/**
 * The two tags story 22 adds (granted by the orchestrator): `ImageDimensionsRefused` on the `Job` endpoint (422) and
 * `NotBuiltYet` (501) on every endpoint that has no handler yet. Each tag is sent by a web handler and read back from
 * the response: its status, and its body decoded by the tag's own Schema.
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, FileSystem, Layer, Schema, Sink, Stream } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import { apiOf } from "../src/api/api.js";
import { CurrentPrincipal, type Principal, Session } from "../src/api/session.js";
import { ImageDimensionsRefused, NotBuiltYet } from "../src/errors.js";
import { UserId } from "../src/ids.js";
import { testPack } from "./fixtures/testPack.js";
import { UUID7 } from "./helpers.js";

const api = apiOf(testPack);

/**
 * The endpoints that answer `NotBuiltYet`: four inbox messages, every export but `jobs` and `updates` (story 25), and
 * the image.
 */
const NOT_BUILT = [
  "inbox.humanVerdict",
  "inbox.policyVersion",
  "inbox.question",
  "inbox.operatorChange",
  "recordExport.trace",
  "recordExport.financeQueue",
  "recordExport.energy",
  "recordExport.cost",
  "recordExport.evals",
  "recordExport.settingsLog",
  "recordExport.memory",
  "recordExport.drill",
  "recordExport.session",
  "recordExport.answer",
];

/** Every endpoint whose error list decodes `{ _tag }`. */
const endpointsDeclaring = (tag: string): ReadonlyArray<string> => {
  const out: Array<string> = [];
  HttpApi.reflect(api, {
    onGroup: () => {},
    onEndpoint: ({ group, endpoint }) => {
      const declared = [...endpoint.error].some((schema) =>
        Exit.isSuccess(Schema.decodeUnknownExit(schema as unknown as Schema.ConstraintDecoder<unknown>)({ _tag: tag })),
      );
      if (declared) out.push(`${group.identifier}.${endpoint.identifier}`);
    },
  });
  return out;
};

describe("the error lists of story 22", () => {
  it("ImageDimensionsRefused is declared on the Job endpoint only", () => {
    expect(endpointsDeclaring("ImageDimensionsRefused")).toEqual(["inbox.job"]);
  });

  it("NotBuiltYet is declared exactly on the endpoints with no handler yet", () => {
    expect([...endpointsDeclaring("NotBuiltYet")].sort()).toEqual([...NOT_BUILT].sort());
  });

  it("both tags are field-free", () => {
    expect(Object.keys(ImageDimensionsRefused.fields)).toEqual(["_tag"]);
    expect(Object.keys(NotBuiltYet.fields)).toEqual(["_tag"]);
  });
});

// ── A round trip: each tag leaves a web handler with its status ─────────────────────────────────────────────────────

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

const principal: Principal = { userId: UserId.make(UUID7), role: "operator" };
const SessionStub = Layer.succeed(Session)((httpEffect) =>
  Effect.provideService(httpEffect, CurrentPrincipal, principal),
);

const notBuilt = () => Effect.fail(new NotBuiltYet());

const Inbox = HttpApiBuilder.group(api, "inbox", (handlers) =>
  handlers
    .handle("job", () => Effect.fail(new ImageDimensionsRefused()))
    .handle("humanVerdict", notBuilt)
    .handle("policyVersion", notBuilt)
    .handle("question", notBuilt)
    .handle("operatorChange", notBuilt),
).pipe(HttpRouter.provideRequest(MemoryFileSystem));

const Exports = HttpApiBuilder.group(api, "recordExport", (handlers) =>
  handlers
    .handle("jobs", () => Effect.succeed({ _tag: "jobs" as const, rows: [] }))
    .handle("trace", notBuilt)
    .handle("financeQueue", notBuilt)
    .handle("energy", notBuilt)
    .handle("cost", notBuilt)
    .handle("evals", notBuilt)
    .handle("settingsLog", notBuilt)
    .handle("memory", notBuilt)
    .handle("drill", notBuilt)
    .handle("session", notBuilt)
    .handle("updates", () => Effect.succeed(Stream.empty))
    .handle("answer", notBuilt)
    .handle("image", () => Effect.die("unused")),
);

const Unused = [
  HttpApiBuilder.group(api, "auth", (handlers) =>
    handlers
      .handle("signIn", () => Effect.die("unused"))
      .handle("invite", () => Effect.die("unused"))
      .handle("signOut", () => Effect.die("unused")),
  ),
  HttpApiBuilder.group(api, "decision", (handlers) => handlers.handle("get", () => Effect.die("unused"))),
  HttpApiBuilder.group(api, "handOff", (handlers) => handlers.handle("get", () => Effect.die("unused"))),
];

const PNG = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="),
  (c) => c.charCodeAt(0),
);

const json = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

const QUESTION = { _tag: "Question", text: "How many?" };
const POLICY = { _tag: "PolicyVersion", policy: testPack.defaults.policy };

describe("the error lists of story 25", () => {
  const sorted = (xs: ReadonlyArray<string>) => [...xs].sort();
  const inMessages = [
    "inbox.job",
    "inbox.humanVerdict",
    "inbox.policyVersion",
    "inbox.question",
    "inbox.operatorChange",
  ];

  it("MessageRefused and RoleRefused are declared on every in message", () => {
    expect(sorted(endpointsDeclaring("MessageRefused"))).toEqual(sorted(inMessages));
    expect(sorted(endpointsDeclaring("RoleRefused"))).toEqual(sorted(inMessages));
  });

  it("VerdictRefused on the human verdict, ModeMismatch on the operator change", () => {
    expect(endpointsDeclaring("VerdictRefused")).toEqual(["inbox.humanVerdict"]);
    expect(endpointsDeclaring("ModeMismatch")).toEqual(["inbox.operatorChange"]);
  });

  it("a precedent review's refusals are declared on the human verdict alone (story 57)", () => {
    expect(endpointsDeclaring("ProposalNotFound")).toEqual(["inbox.humanVerdict"]);
    expect(endpointsDeclaring("ProposalReviewed")).toEqual(["inbox.humanVerdict"]);
    // An approval when the kind's layer is full (story 58).
    expect(endpointsDeclaring("MemoryAtCapacity")).toEqual(["inbox.humanVerdict"]);
    expect(endpointsDeclaring("MemoryUnavailable")).toEqual([]);
  });

  it("a merge review's refusals are declared on the human verdict alone (story 59)", () => {
    expect(endpointsDeclaring("MergeNotFound")).toEqual(["inbox.humanVerdict"]);
    expect(endpointsDeclaring("MergeNotAwaitingReview")).toEqual(["inbox.humanVerdict"]);
  });

  it("the operator change's refusals are declared on it (two of them on the human verdict too); a store failure is declared nowhere", () => {
    for (const tag of [
      "UnknownSetting",
      "ValueRefused",
      "SettingIsFixed",
      "ChangeNotFound",
      "ChangeAlreadyApplied",
      "ConfirmerIsProposer",
      "ExampleRefused",
      "BundleValuesRefused",
      "OverrideStale",
    ]) {
      expect(endpointsDeclaring(tag), tag).toEqual(["inbox.operatorChange"]);
    }
    // An override's refusals (story 87): a restore waits for a second operator, and a kind its promotion does not name
    // is refused, on the human verdict and on the operator change that confirms it.
    for (const tag of ["ConfirmationMissing", "OverrideNotEarnable"]) {
      expect(sorted(endpointsDeclaring(tag)), tag).toEqual(sorted(["inbox.humanVerdict", "inbox.operatorChange"]));
    }
    for (const tag of ["EventRefused", "RecordUnavailable", "SettingsUnavailable"]) {
      expect(endpointsDeclaring(tag), tag).toEqual([]);
    }
  });

  it("NotVisible on the reads by id; NotYetIssued on the decision, the hand-off and the answer (story 69)", () => {
    expect(sorted(endpointsDeclaring("NotVisible"))).toEqual(
      sorted([
        "decision.get",
        "handOff.get",
        "recordExport.trace",
        "recordExport.energy",
        "recordExport.image",
        "recordExport.answer",
        // An operator's unknown run (story 58).
        "recordExport.memory",
      ]),
    );
    expect(sorted(endpointsDeclaring("NotYetIssued"))).toEqual(
      sorted(["decision.get", "handOff.get", "recordExport.answer"]),
    );
  });

  it("REQ-548: QuestionNoQueryFits is declared on the question endpoint alone", () => {
    expect(endpointsDeclaring("QuestionNoQueryFits")).toEqual(["inbox.question"]);
  });
});

describe("a round trip through a web handler (story 22)", () => {
  it("each tag leaves with its status and decodes by its own Schema", async () => {
    const routes = HttpApiBuilder.layer(api).pipe(
      Layer.provide([Inbox, Exports, ...Unused]),
      Layer.provide(SessionStub),
      Layer.provide(Layer.mergeAll(HttpServer.layerServices, MemoryFileSystem)),
    );
    const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
    try {
      const form = new FormData();
      form.append("image", new Blob([PNG], { type: "image/png" }), "photo.png");
      const job = await handler(new Request("http://localhost/api/inbox/job", { method: "POST", body: form }));
      expect(job.status).toBe(422);
      expect(Schema.decodeUnknownSync(ImageDimensionsRefused)(await job.json())).toBeInstanceOf(ImageDimensionsRefused);

      const requests: ReadonlyArray<readonly [string, RequestInit?]> = [
        ["/api/inbox/question", json(QUESTION)],
        ["/api/inbox/policy-version", json(POLICY)],
        [
          "/api/inbox/human-verdict",
          json({ _tag: "Review", subject: { _tag: "Merge", distillationId: UUID7 }, approve: true }),
        ],
        ["/api/inbox/operator-change", json({ _tag: "AdvanceWorkingDay", why: "a test" })],
        ["/api/exports/trace/01890a5d-ac96-774b-bcce-b302099a8058"],
        ["/api/exports/finance-queue"],
        ["/api/exports/energy"],
        ["/api/exports/cost"],
        ["/api/exports/evals"],
        ["/api/exports/settings-log"],
        ["/api/exports/memory"],
        ["/api/exports/drill"],
        ["/api/exports/session"],
        ["/api/exports/answers/01890a5d-ac96-774b-bcce-b302099a8058"],
      ];
      for (const [path, init] of requests) {
        const response = await handler(new Request(`http://localhost${path}`, init));
        expect(response.status, path).toBe(501);
        expect(Schema.decodeUnknownSync(NotBuiltYet)(await response.json()), path).toBeInstanceOf(NotBuiltYet);
      }

      // Positive control: the one built export answers 200.
      const jobs = await handler(new Request("http://localhost/api/exports/jobs"));
      expect(jobs.status).toBe(200);
    } finally {
      await dispose();
    }
  });
});
