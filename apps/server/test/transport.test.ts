/**
 * The server's transport with no database (story 25): the failure mapper, the scans of REQ-133, REQ-135, REQ-138 and
 * REQ-278, and the route count (the server answers no route the API does not hold).
 *
 * `@kernel/auth` is a stub keyed by token; the Inbox and the Outbox are stubs that record every call and refuse it.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { AuthService } from "@kernel/auth/AuthService";
import { SessionRefused, SignInRefused } from "@kernel/auth/errors";
import type { Principal as AuthPrincipal } from "@kernel/auth/Role";
import { AuthConfig } from "@kernel/config/AuthConfig";
import { RoleRefused } from "@kernel/domain/api/errors";
import {
  BundleValuesRefused,
  ChangeAlreadyApplied,
  ChangeNotFound,
  ConfirmationMissing,
  ConfirmerIsProposer,
  ExampleRefused,
  MessageRefused,
  ModeMismatch,
  NotBuiltYet,
  NotVisible,
  NotYetIssued,
  SettingIsFixed,
  UnknownSetting,
  ValueRefused,
  VerdictRefused,
} from "@kernel/domain/errors";
import { UserId } from "@kernel/domain/ids";
import { Inbox } from "@kernel/kernel/inbox/Inbox";
import { Outbox } from "@kernel/kernel/outbox/Outbox";
import { RecordUnavailable } from "@kernel/kernel/record/errors";
import { SettingsUnavailable } from "@kernel/kernel/settings/errors";
import { ReceiptApi } from "@kernel/receipts/api";
import { Effect, Exit, Layer, Logger, Metric, Option, Redacted, Stream } from "effect";
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/http";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import { AuthGroupLive } from "../src/auth.js";
import { toDeclared } from "../src/errors.js";
import { DecisionGroupLive } from "../src/groups/decision.js";
import { HandOffGroupLive } from "../src/groups/handOff.js";
import { InboxGroupLive } from "../src/groups/inbox.js";
import { RecordExportGroupLive } from "../src/groups/recordExport.js";
import { SessionLive } from "../src/session.js";
import { noticesFor, UpdateHub } from "../src/updates.js";

const SRC = join(import.meta.dirname, "../src");
const JOB = "0193b6f0-0000-7000-8000-00000000a001";
const USER = {
  employee: "0193b6f0-0000-7000-8000-000000000001",
  finance: "0193b6f0-0000-7000-8000-000000000002",
  operator: "0193b6f0-0000-7000-8000-000000000003",
} as const;

const principal = (role: AuthPrincipal["role"]): AuthPrincipal => ({ userId: USER[role], name: role, role });

const authStub = Layer.succeed(
  AuthService,
  AuthService.of({
    signIn: () => Effect.fail(new SignInRefused()),
    signInByInvite: () => Effect.fail(new SignInRefused()),
    authenticate: (token) => {
      const role = token.replace("tok-", "") as AuthPrincipal["role"];
      return role in USER
        ? Effect.succeed({
            principal: principal(role),
            session: { id: `session-${token}`, expiresAt: new Date("2030-01-01T00:00:00Z") },
            refreshedTo: Option.none(),
          })
        : Effect.fail(new SessionRefused());
    },
    signOut: () => Effect.succeed(true),
    seedUser: () => Effect.die("unused"),
  }),
);

const authConfig = Layer.succeed(AuthConfig, {
  secret: Redacted.make("x".repeat(32)),
  sessionIdleSeconds: 604800,
  sessionAbsoluteSeconds: 2592000,
  sessionUpdateAgeSeconds: 86400,
  sessionFreshAgeSeconds: 900,
  argon2MemoryCost: 65536,
  argon2TimeCost: 3,
  argon2Parallelism: 1,
  hashConcurrency: 1,
  cookieSecure: false,
});

/** One call the stubs saw: which read or message, from whom, with what. */
interface Call {
  readonly kind: string;
  readonly userId: string;
  readonly role: string;
  readonly argument: unknown;
}

/** An Inbox and an Outbox that record each call and answer it with `answer`'s failure. */
const kernelStubs = (calls: Array<Call>, answer: (kind: string) => Effect.Effect<never, unknown>) => {
  const seen = (kind: string, p: { readonly userId: string; readonly role: string }, argument: unknown) => {
    calls.push({ kind, userId: p.userId, role: p.role, argument });
    return answer(kind);
  };
  return Layer.mergeAll(
    Layer.succeed(Inbox, Inbox.of({ accept: (message, p) => seen("accept", p, message) as never })),
    Layer.succeed(
      Outbox,
      Outbox.of({
        decision: (jobId, p) => seen("decision", p, jobId) as never,
        handOff: (jobId, p) => seen("handOff", p, jobId) as never,
        image: (imageId, p) => seen("image", p, imageId) as never,
        export: ((name: string, p: { readonly userId: string; readonly role: string }, params: unknown) =>
          seen(`export:${name}`, p, params)) as never,
      }),
    ),
    Layer.succeed(UpdateHub, UpdateHub.of({ notifications: Stream.never })),
  );
};

const groups = Layer.mergeAll(
  AuthGroupLive,
  InboxGroupLive,
  DecisionGroupLive,
  HandOffGroupLive,
  RecordExportGroupLive,
);

const handlerFor = (calls: Array<Call>, answer: (kind: string) => Effect.Effect<never, unknown>) => {
  const routes = HttpApiBuilder.layer(ReceiptApi).pipe(
    Layer.provide(groups),
    Layer.provide(SessionLive),
    Layer.provide(Layer.mergeAll(authStub, authConfig, kernelStubs(calls, answer))),
    Layer.provide(HttpServer.layerServices),
  );
  return HttpRouter.toWebHandler(routes, { disableLogger: true });
};

const send = async (
  handler: (request: Request) => Promise<Response>,
  path: string,
  role: AuthPrincipal["role"],
  init: RequestInit = {},
) => {
  const response = await handler(
    new Request(`http://localhost${path}`, { ...init, headers: { ...init.headers, cookie: `session=tok-${role}` } }),
  );
  const text = await response.text();
  let tag: string | undefined;
  try {
    tag = (JSON.parse(text) as { readonly _tag?: string })._tag;
  } catch {
    tag = undefined;
  }
  return { status: response.status, tag, text };
};

const json = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

describe("toDeclared (story 25, AD-18)", () => {
  const decision = ReceiptApi.groups.decision.endpoints.get;
  const verdict = ReceiptApi.groups.inbox.endpoints.humanVerdict;

  it.effect("a declared tag leaves as the endpoint's own class of that tag", () =>
    Effect.gen(function* () {
      for (const [endpoint, error, cls] of [
        [decision, new NotYetIssued(), NotYetIssued],
        [decision, new NotVisible(), NotVisible],
        [decision, new RoleRefused(), RoleRefused],
        [verdict, new VerdictRefused(), VerdictRefused],
        [verdict, new MessageRefused(), MessageRefused],
        [verdict, new NotBuiltYet(), NotBuiltYet],
      ] as const) {
        const exit = yield* Effect.exit(Effect.fail(error).pipe(toDeclared(endpoint)));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail");
          expect(failure && "error" in failure ? failure.error : undefined).toBeInstanceOf(cls);
        }
      }
    }),
  );

  it.effect("an undeclared tag, a defect and a tagless failure are an empty 500, counted, logged by tag only", () => {
    const lines: Array<string> = [];
    const logger = Logger.layer([Logger.map(Logger.formatLogFmt, (line) => void lines.push(line))]);
    const secret = "postgres://kernel:s3cret@db/select-content-of-the-receipt";
    return Effect.gen(function* () {
      const cases: ReadonlyArray<Effect.Effect<never, unknown>> = [
        Effect.fail(new RecordUnavailable()),
        // VerdictRefused is not declared on the decision endpoint.
        Effect.fail(new VerdictRefused()),
        Effect.die(Object.assign(new Error(secret), { _tag: "SqlError" })),
        Effect.fail(secret),
      ];
      for (const failing of cases) {
        const answered = yield* failing.pipe(toDeclared(decision));
        expect(HttpServerResponse.isHttpServerResponse(answered)).toBe(true);
        if (HttpServerResponse.isHttpServerResponse(answered)) {
          expect(answered.status).toBe(500);
          expect(answered.body._tag).toBe("Empty");
        }
      }
      const counted = (yield* Metric.snapshot).filter((s) => s.id === "kernel_server_undeclared_failures_total");
      const byTag = Object.fromEntries(
        counted.map((s) => [String(s.attributes?.["error.tag"]), s.type === "Counter" ? Number(s.state.count) : -1]),
      );
      expect(byTag).toEqual({ RecordUnavailable: 1, VerdictRefused: 1, SqlError: 1, UnknownError: 1 });
      expect(lines.filter((line) => line.includes("undeclared failure"))).toHaveLength(4);
      expect(lines.join("\n")).not.toContain("s3cret");
      expect(lines.join("\n")).not.toContain("select-content");
    }).pipe(Effect.provide(logger), Effect.provideService(Metric.MetricRegistry, new Map()));
  });

  it.effect("an interruption stays an interruption", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(Effect.interrupt.pipe(toDeclared(decision)));
      expect(Exit.isFailure(exit) && exit.cause.reasons.every((reason) => reason._tag === "Interrupt")).toBe(true);
    }),
  );
});

describe("noticesFor (story 25, AD-18, AD-20)", () => {
  it.effect(
    "drops NotVisible silently; a store failure is counted, logged by its tag and ENDS the stream; never fails",
    () => {
      const lines: Array<string> = [];
      const logger = Logger.layer([Logger.map(Logger.formatLogFmt, (line) => void lines.push(line))]);
      const outbox = Outbox.of({
        decision: () => Effect.die("unused"),
        handOff: () => Effect.die("unused"),
        image: () => Effect.die("unused"),
        export: ((_name: string, _p: unknown, payload: unknown) =>
          payload === "hidden"
            ? Effect.fail(new NotVisible())
            : payload === "broken"
              ? Effect.fail(new RecordUnavailable())
              : Effect.succeed({ _tag: "updates", eventId: payload })) as never,
      });
      const hub = { notifications: Stream.make("hidden", "e1", "hidden", "e2", "broken", "e3") };
      return Effect.gen(function* () {
        const notices = yield* Stream.runCollect(
          noticesFor(hub, outbox, { userId: UserId.make(USER.employee), role: "employee" }),
        );
        // The store failure ends the stream (the client reconnects and re-reads): e3 is never sent on this stream.
        expect([...notices].map((n) => n.eventId)).toEqual(["e1", "e2"]);
        const counted = (yield* Metric.snapshot).filter((m) => m.id === "kernel_server_undeclared_failures_total");
        expect(
          counted.map((m) => [String(m.attributes?.["error.tag"]), m.type === "Counter" ? Number(m.state.count) : -1]),
        ).toEqual([["RecordUnavailable", 1]]);
        expect(lines.filter((line) => line.includes("undeclared failure"))).toHaveLength(1);
        expect(lines.join("\n")).not.toContain("NotVisible");
      }).pipe(Effect.provide(logger), Effect.provideService(Metric.MetricRegistry, new Map()));
    },
  );
});

describe("the handlers over the Inbox and the Outbox (REQ-131, REQ-132, REQ-133, REQ-135)", () => {
  it("every in message reaches Inbox.accept with the session's principal; its refusals keep their status", async () => {
    const calls: Array<Call> = [];
    const answer = () => Effect.fail(new MessageRefused());
    const { handler, dispose } = handlerFor(calls, answer);
    try {
      const policy = await send(handler, "/api/inbox/policy-version", "operator", json({ _tag: "PolicyVersion" }));
      // The payload's own Schema refuses it before the kernel (REQ-134).
      expect(policy.status).toBe(400);
      expect(calls).toEqual([]);
      const change = await send(
        handler,
        "/api/inbox/operator-change",
        "operator",
        json({ _tag: "AdvanceWorkingDay", why: "a test", userId: USER.employee }),
      );
      expect([change.status, change.tag]).toEqual([400, "MessageRefused"]);
      expect(calls).toEqual([
        {
          kind: "accept",
          userId: USER.operator,
          role: "operator",
          argument: { _tag: "AdvanceWorkingDay", why: "a test" },
        },
      ]);
    } finally {
      await dispose();
    }
  });

  it("the operator change's refusals keep their statuses; a store failure (SettingsUnavailable) is an empty 500", async () => {
    const rows: ReadonlyArray<readonly [Effect.Effect<never, unknown>, number, string | undefined]> = [
      [Effect.fail(new UnknownSetting()), 422, "UnknownSetting"],
      [Effect.fail(new ValueRefused()), 422, "ValueRefused"],
      [Effect.fail(new SettingIsFixed()), 409, "SettingIsFixed"],
      [Effect.fail(new ConfirmationMissing()), 409, "ConfirmationMissing"],
      [Effect.fail(new ChangeNotFound()), 404, "ChangeNotFound"],
      [Effect.fail(new ChangeAlreadyApplied()), 409, "ChangeAlreadyApplied"],
      [Effect.fail(new ConfirmerIsProposer()), 409, "ConfirmerIsProposer"],
      [Effect.fail(new ExampleRefused()), 422, "ExampleRefused"],
      [Effect.fail(new BundleValuesRefused()), 422, "BundleValuesRefused"],
      [Effect.fail(new ModeMismatch()), 409, "ModeMismatch"],
      [Effect.fail(new SettingsUnavailable()), 500, undefined],
      [Effect.fail(new RecordUnavailable()), 500, undefined],
    ];
    for (const [failure, status, tag] of rows) {
      const { handler, dispose } = handlerFor([], () => failure);
      try {
        const answered = await send(
          handler,
          "/api/inbox/operator-change",
          "operator",
          json({ _tag: "AdvanceWorkingDay", why: "a test" }),
        );
        expect([answered.status, answered.tag], String(tag)).toEqual([status, tag]);
        if (status === 500) {
          expect(answered.text).toBe("");
        }
      } finally {
        await dispose();
      }
    }
  });

  it("a role refusal inside a handler is 403 RoleRefused; the session's role refusal comes before the kernel", async () => {
    const calls: Array<Call> = [];
    const { handler, dispose } = handlerFor(calls, () => Effect.fail(new RoleRefused()));
    try {
      // The operator may send OperatorChange; a variant's own line refusing the role is the handler's refusal.
      const inside = await send(
        handler,
        "/api/inbox/operator-change",
        "operator",
        json({ _tag: "AdvanceWorkingDay", why: "a test" }),
      );
      expect([inside.status, inside.tag]).toEqual([403, "RoleRefused"]);
      expect(calls.map((call) => call.kind)).toEqual(["accept"]);
      const before = calls.length;
      const outside = await send(handler, "/api/exports/finance-queue", "employee");
      expect([outside.status, outside.tag]).toEqual([403, "RoleRefused"]);
      expect(calls.length).toBe(before);
    } finally {
      await dispose();
    }
  });

  it("every read endpoint answers from the Outbox, for the session's principal, with params and query", async () => {
    const calls: Array<Call> = [];
    const { handler, dispose } = handlerFor(calls, (kind) =>
      Effect.fail(kind.startsWith("export:") ? new NotBuiltYet() : new NotVisible()),
    );
    try {
      const reads: ReadonlyArray<readonly [string, AuthPrincipal["role"], string, unknown, number]> = [
        [`/api/decisions/${JOB}`, "employee", "decision", JOB, 404],
        [`/api/hand-offs/${JOB}`, "finance", "handOff", JOB, 404],
        [`/api/exports/images/${"ab".repeat(32)}`, "operator", "image", "ab".repeat(32), 404],
        ["/api/exports/jobs", "employee", "export:jobs", {}, 500],
        [`/api/exports/trace/${JOB}`, "operator", "export:trace", { jobId: JOB }, 501],
        ["/api/exports/energy?fromDay=2&toDay=5", "operator", "export:energy", { fromDay: 2, toDay: 5 }, 501],
        ["/api/exports/cost?toDay=4", "operator", "export:cost", { toDay: 4 }, 501],
        ["/api/exports/finance-queue", "finance", "export:financeQueue", {}, 501],
        ["/api/exports/evals", "operator", "export:evals", {}, 501],
        ["/api/exports/settings-log", "operator", "export:settingsLog", {}, 501],
        ["/api/exports/memory", "finance", "export:memory", {}, 501],
        ["/api/exports/drill", "operator", "export:drill", {}, 501],
        ["/api/exports/session", "employee", "export:session", {}, 501],
        [`/api/exports/answers/${JOB}`, "employee", "export:answer", { questionId: JOB }, 501],
      ];
      for (const [path, role, kind, argument, status] of reads) {
        calls.length = 0;
        const answered = await send(handler, `${path}${path.includes("?") ? "&" : "?"}userId=${USER.operator}`, role);
        expect(answered.status, path).toBe(status);
        expect(calls, path).toEqual([{ kind, userId: USER[role], role, argument }]);
      }
    } finally {
      await dispose();
    }
  });
});

/** The handler files of the server: each group, sign-in, the session middleware, the update stream, the mapper. */
const handlerFiles = [
  ...readdirSync(join(SRC, "groups")).map((name) => join("groups", name)),
  "auth.ts",
  "session.ts",
  "updates.ts",
  "errors.ts",
];

const importsOf = (file: string): ReadonlyArray<string> =>
  [...readFileSync(join(SRC, file), "utf8").matchAll(/\bfrom\s+"([^"]+)"/g)].map((match) => match[1] ?? "");

const everySourceFile = (dir = SRC, prefix = ""): ReadonlyArray<string> =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? everySourceFile(join(dir, entry.name), join(prefix, entry.name))
      : entry.name.endsWith(".ts")
        ? [join(prefix, entry.name)]
        : [],
  );

describe("scans of the server's source", () => {
  it("REQ-133: the handler files reach the kernel only through the Inbox and the Outbox", () => {
    const allowed = new Set(["@kernel/kernel/inbox/Inbox", "@kernel/kernel/outbox/Outbox"]);
    const reached = handlerFiles.flatMap((file) =>
      importsOf(file)
        .filter((specifier) => specifier.startsWith("@kernel/kernel"))
        .map((specifier) => `${file}: ${specifier}`),
    );
    expect(reached.length).toBeGreaterThan(0);
    expect(reached.filter((line) => !allowed.has(line.split(": ")[1] ?? ""))).toEqual([]);
    // Every in message goes through `Inbox.accept`: the inbox group calls it, and no other file names the Inbox.
    expect(readFileSync(join(SRC, "groups/inbox.ts"), "utf8")).toContain("inbox.accept(");
    // No handler file reaches a table of its own.
    expect(handlerFiles.flatMap((file) => importsOf(file).filter((s) => s.startsWith("@kernel/db/schema")))).toEqual(
      [],
    );
  });

  it("REQ-133: the composition imports from the kernel only its named allowlist", () => {
    const allowlist = new Set([
      "@kernel/kernel/calendar/Calendar",
      "@kernel/kernel/inbox/Inbox",
      // The ladder the Inbox's bundle handler reads (story 48).
      "@kernel/kernel/ladder/Ladder",
      // The memory the Inbox's review of a precedent writes and the memory export reads (story 57).
      "@kernel/kernel/memory/Memory",
      // The review store a promotion's signature writes through (story 50).
      "@kernel/kernel/memory/Reviews",
      "@kernel/kernel/outbox/Outbox",
      "@kernel/kernel/pack",
      "@kernel/kernel/record/Record",
      "@kernel/kernel/settings/Settings",
      "@kernel/kernel/workflows/walk",
    ]);
    const kernelImports = everySourceFile()
      .filter((file) => !handlerFiles.includes(file))
      .flatMap((file) =>
        importsOf(file)
          .filter((s) => s.startsWith("@kernel/kernel"))
          .map((s) => `${file}: ${s}`),
      );
    expect(kernelImports.every((line) => line.startsWith("compose.ts: "))).toBe(true);
    expect(kernelImports.filter((line) => !allowlist.has(line.replace("compose.ts: ", "")))).toEqual([]);
  });

  it("REQ-135: every read handler answers what the Outbox returned; no handler builds an out message itself", () => {
    for (const file of ["groups/decision.ts", "groups/handOff.ts", "groups/recordExport.ts"]) {
      const source = readFileSync(join(SRC, file), "utf8");
      expect(source, file).toMatch(/outbox\.(decision|handOff|export|image)\(/);
      expect(source, file).not.toMatch(/_tag:\s*"(Decision|HandOff|jobs|trace|energy|updates|session)"/);
    }
    expect(readFileSync(join(SRC, "updates.ts"), "utf8")).toContain('outbox.export("updates"');
  });

  it("REQ-138: no WebSocket and no upgrade anywhere in the server or the API", () => {
    const apiSource = readFileSync(join(import.meta.dirname, "../../../packages/domain/src/api/api.ts"), "utf8");
    for (const [file, source] of [
      ...everySourceFile().map((file) => [file, readFileSync(join(SRC, file), "utf8")] as const),
      ["api.ts", apiSource] as const,
    ]) {
      expect(source, file).not.toMatch(/websocket|\bUpgrade\b|\.upgrade\b/i);
    }
    let upgrades = 0;
    HttpApi.reflect(ReceiptApi, {
      onGroup: () => {},
      onEndpoint: ({ endpoint }) => {
        for (const schema of endpoint.success)
          if ((schema as { readonly _tag?: string })._tag === "Upgrade") upgrades++;
      },
    });
    expect(upgrades).toBe(0);
  });

  it("no server file adds a route of its own: every route is the API's, through HttpApiBuilder.layer", () => {
    for (const file of everySourceFile()) {
      const source = readFileSync(join(SRC, file), "utf8");
      expect(source, file).not.toMatch(
        /\.add\(\s*"(GET|POST|PUT|PATCH|DELETE|\*)"|\baddAll\(|HttpRouter\.(add|use|route)\b/,
      );
    }
    expect(readFileSync(join(SRC, "compose.ts"), "utf8")).toContain("HttpApiBuilder.layer(ReceiptApi)");
  });

  it("REQ-278: the server imports no model provider and reads no provider key", () => {
    const providerImport =
      /@effect\/ai|effect\/unstable\/ai|effect\/ai|@kernel\/agents|@kernel\/kernel\/gateway|openai|bedrock|anthropic/i;
    const providerKey = /AWS_|OPENAI|ANTHROPIC|BEDROCK|TYPESAFE|OPENCODE|API_KEY|PROVIDER/;
    for (const file of everySourceFile()) {
      expect(
        importsOf(file).filter((s) => providerImport.test(s)),
        file,
      ).toEqual([]);
      expect(readFileSync(join(SRC, file), "utf8"), file).not.toMatch(providerKey);
    }
    const manifest = JSON.parse(readFileSync(join(import.meta.dirname, "../package.json"), "utf8")) as {
      readonly dependencies: Readonly<Record<string, string>>;
    };
    expect(Object.keys(manifest.dependencies).filter((name) => providerImport.test(name))).toEqual([]);
  });
});

describe("the route count (story 25, beyond the criteria)", () => {
  it.effect("the server registers exactly the API's endpoints, and no other route", () =>
    Effect.gen(function* () {
      const registered: Array<string> = [];
      const recording = Layer.effect(
        HttpRouter.HttpRouter,
        Effect.map(HttpRouter.make, (router) =>
          HttpRouter.HttpRouter.of({
            ...router,
            add: (method, path, handler, options) => {
              registered.push(`${method} ${path}`);
              return router.add(method, path, handler, options);
            },
            addAll: (routes) => {
              for (const route of routes) registered.push(`${route.method} ${route.path}`);
              return router.addAll(routes);
            },
          }),
        ),
      );
      const declared: Array<string> = [];
      HttpApi.reflect(ReceiptApi, {
        onGroup: () => {},
        onEndpoint: ({ endpoint }) => void declared.push(`${endpoint.method} ${endpoint.path}`),
      });
      yield* Layer.build(
        HttpApiBuilder.layer(ReceiptApi).pipe(
          Layer.provide(groups),
          Layer.provide(SessionLive),
          Layer.provide(
            Layer.mergeAll(
              authStub,
              authConfig,
              kernelStubs([], () => Effect.die("unused")),
            ),
          ),
          Layer.provide(recording),
          Layer.provide(HttpServer.layerServices),
        ),
      );
      console.log(`route count: ${registered.length} registered, ${declared.length} declared by ReceiptApi`);
      expect([...registered].sort()).toEqual([...declared].sort());
      expect(registered.length).toBe(23);
    }),
  );
});
