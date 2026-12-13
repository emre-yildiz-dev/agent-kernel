/**
 * The `Session` middleware and the server's composition, with no database (story 24): REQ-273, the role table and its
 * refusals; REQ-384, the server's `Pack` is the receipt pack itself; and a composition that refuses to listen on a
 * database with no mode. `@kernel/auth` is a stub keyed by token, the Outbox a stub that answers the session export.
 */
import { describe, expect, it } from "@effect/vitest";
import { AuthService } from "@kernel/auth/AuthService";
import { SessionRefused, SignInRefused } from "@kernel/auth/errors";
import type { Principal as AuthPrincipal } from "@kernel/auth/Role";
import { AuthConfig, type AuthConfigShape } from "@kernel/config/AuthConfig";
import { ClusterConfig } from "@kernel/config/ClusterConfig";
import { DbConfig } from "@kernel/config/DbConfig";
import { OtelConfig } from "@kernel/config/OtelConfig";
import { ServerConfig } from "@kernel/config/ServerConfig";
import { Db } from "@kernel/db/Db";
import { Session } from "@kernel/domain/api/session";
import { NotBuiltYet } from "@kernel/domain/errors";
import type { Mode } from "@kernel/domain/messages/out/exports/session";
import { WorkingDay } from "@kernel/domain/vocabulary";
import { WorkflowTestLive } from "@kernel/durable/testing";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Inbox } from "@kernel/kernel/inbox/Inbox";
import { Outbox } from "@kernel/kernel/outbox/Outbox";
import { Pack } from "@kernel/kernel/pack";
import { ReceiptApi } from "@kernel/receipts/api";
import { receiptPack } from "@kernel/receipts/pack";
import { Effect, Exit, Layer, Option, Redacted, Schema, Stream } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { AuthGroupLive } from "../src/auth.js";
import { bunListener, composeServer } from "../src/compose.js";
import { DecisionGroupLive } from "../src/groups/decision.js";
import { HandOffGroupLive } from "../src/groups/handOff.js";
import { InboxGroupLive } from "../src/groups/inbox.js";
import { RecordExportGroupLive } from "../src/groups/recordExport.js";
import { SessionLive } from "../src/session.js";
import { UpdateHub } from "../src/updates.js";

const USER = {
  employee: "0193b6f0-0000-7000-8000-000000000001",
  finance: "0193b6f0-0000-7000-8000-000000000002",
  operator: "0193b6f0-0000-7000-8000-000000000003",
} as const;

const principal = (role: AuthPrincipal["role"]): AuthPrincipal => ({ userId: USER[role], name: role, role });
const LATER = new Date("2030-01-01T00:00:00Z");

/** Tokens the stub accepts; `refresh` is a finance session whose expiry this call moved. */
const TOKENS: Readonly<Record<string, { readonly principal: AuthPrincipal; readonly refreshed: boolean }>> = {
  "tok-employee": { principal: principal("employee"), refreshed: false },
  "tok-finance": { principal: principal("finance"), refreshed: false },
  "tok-operator": { principal: principal("operator"), refreshed: false },
  "tok-refresh": { principal: principal("finance"), refreshed: true },
};

const authStub = Layer.succeed(
  AuthService,
  AuthService.of({
    signIn: () => Effect.fail(new SignInRefused()),
    signInByInvite: () => Effect.fail(new SignInRefused()),
    authenticate: (token) => {
      const found = TOKENS[token];
      return found === undefined
        ? Effect.fail(new SessionRefused())
        : Effect.succeed({
            principal: found.principal,
            session: { id: `session-${token}`, expiresAt: LATER },
            refreshedTo: found.refreshed ? Option.some(LATER) : Option.none(),
          });
    },
    signOut: () => Effect.succeed(true),
    seedUser: () => Effect.die("unused"),
  }),
);

const authConfig = (cookieSecure: boolean): AuthConfigShape => ({
  secret: Redacted.make("x".repeat(32)),
  sessionIdleSeconds: 604800,
  sessionAbsoluteSeconds: 2592000,
  sessionUpdateAgeSeconds: 86400,
  sessionFreshAgeSeconds: 900,
  argon2MemoryCost: 65536,
  argon2TimeCost: 3,
  argon2Parallelism: 1,
  hashConcurrency: 1,
  cookieSecure,
});

/** An Outbox that answers the session export from the principal it is handed, and `NotBuiltYet` for the others. */
const outboxStub = Layer.succeed(
  Outbox,
  Outbox.of({
    decision: () => Effect.die("unused"),
    handOff: () => Effect.die("unused"),
    image: () => Effect.die("unused"),
    export: ((name: string, p: { readonly userId: string; readonly role: string }) =>
      name === "session"
        ? Effect.succeed({
            _tag: "session",
            userId: p.userId,
            name: p.role,
            role: p.role,
            mode: "simulation",
            anchorDate: "2026-12-01",
            workingDay: 0,
            // The daily question limit, for the roles that may ask (story 70).
            ...(p.role === "finance" ? {} : { questionsPerDay: 30 }),
          })
        : Effect.fail(new NotBuiltYet())) as never,
  }),
);

/** The Inbox and the update hub, unused by these tests. */
const inboxStub = Layer.succeed(Inbox, Inbox.of({ accept: () => Effect.die("unused") }));
const hubStub = Layer.succeed(UpdateHub, UpdateHub.of({ notifications: Stream.never }));

/** The API's routes behind the real `Session`, on a web handler. */
const handlerFor = (cookieSecure = false) => {
  const services = Layer.mergeAll(
    authStub,
    outboxStub,
    inboxStub,
    hubStub,
    Layer.succeed(AuthConfig, authConfig(cookieSecure)),
  );
  const groups = Layer.mergeAll(
    AuthGroupLive,
    InboxGroupLive,
    DecisionGroupLive,
    HandOffGroupLive,
    RecordExportGroupLive,
  );
  const routes = HttpApiBuilder.layer(ReceiptApi).pipe(
    Layer.provide(groups),
    Layer.provide(SessionLive),
    Layer.provide(services),
    Layer.provide(HttpServer.layerServices),
  );
  return HttpRouter.toWebHandler(routes, { disableLogger: true });
};

const get = (path: string, cookie?: string) =>
  new Request(`http://localhost${path}`, cookie === undefined ? {} : { headers: { cookie } });

/** Calls `path` and returns the status and the body's tag (if any). */
const call = async (handler: (r: Request) => Promise<Response>, path: string, cookie?: string) => {
  const response = await handler(get(path, cookie));
  const text = await response.text();
  let tag: string | undefined;
  try {
    tag = (JSON.parse(text) as { readonly _tag?: string })._tag;
  } catch {
    tag = undefined;
  }
  return { status: response.status, tag, response };
};

describe("the Session middleware (REQ-273)", () => {
  it("refuses a request with no cookie, an empty one or an unknown token as NoSession, 401", async () => {
    const { handler, dispose } = handlerFor();
    try {
      for (const cookie of [undefined, "session=", "session=forged", "other=tok-employee"]) {
        const answer = await call(handler, "/api/exports/session", cookie);
        expect([answer.status, answer.tag], String(cookie)).toEqual([401, "NoSession"]);
      }
    } finally {
      await dispose();
    }
  });

  it("refuses a role the endpoint's Roles does not name as RoleRefused, 403; a named role passes", async () => {
    const { handler, dispose } = handlerFor();
    try {
      // financeQueue names finance only; the Outbox stub refuses it, so a passing request meets NotBuiltYet.
      const rows: ReadonlyArray<readonly [string, string, number, string]> = [
        ["/api/exports/finance-queue", "tok-employee", 403, "RoleRefused"],
        ["/api/exports/finance-queue", "tok-operator", 403, "RoleRefused"],
        ["/api/exports/finance-queue", "tok-finance", 501, "NotBuiltYet"],
        ["/api/exports/energy", "tok-employee", 403, "RoleRefused"],
        ["/api/exports/energy", "tok-operator", 501, "NotBuiltYet"],
        ["/api/exports/session", "tok-employee", 200, "session"],
        ["/api/exports/session", "tok-finance", 200, "session"],
        ["/api/exports/session", "tok-operator", 200, "session"],
      ];
      for (const [path, token, status, tag] of rows) {
        const answer = await call(handler, path, `session=${token}`);
        expect([answer.status, answer.tag], `${token} ${path}`).toEqual([status, tag]);
      }
    } finally {
      await dispose();
    }
  });

  it("hands the handler the principal of the session, never anything else (INV-17)", async () => {
    const { handler, dispose } = handlerFor();
    try {
      const response = await handler(get("/api/exports/session?userId=x&role=operator", "session=tok-employee"));
      expect(response.status).toBe(200);
      const body = (await response.json()) as { readonly userId: string; readonly role: string };
      expect(body.userId).toBe(USER.employee);
      expect(body.role).toBe("employee");
    } finally {
      await dispose();
    }
  });

  it("writes the cookie again when validation moved the session's expiry, and only then", async () => {
    const { handler, dispose } = handlerFor();
    try {
      const refreshed = await handler(get("/api/exports/session", "session=tok-refresh"));
      expect(refreshed.status).toBe(200);
      const [cookie] = refreshed.headers.getSetCookie();
      expect(cookie).toMatch(/^session=tok-refresh;/);
      expect(cookie).toContain("HttpOnly");
      expect(cookie).toContain("SameSite=Lax");
      expect(cookie).toContain("Path=/");
      expect(cookie).toContain(`Expires=${LATER.toUTCString()}`);
      expect(cookie).not.toContain("Secure");
      const kept = await handler(get("/api/exports/session", "session=tok-finance"));
      expect(kept.headers.getSetCookie()).toEqual([]);
    } finally {
      await dispose();
    }
  });

  it("with secure cookies, reads __Host-session first and still the plain name", async () => {
    const { handler, dispose } = handlerFor(true);
    try {
      expect((await call(handler, "/api/exports/session", "__Host-session=tok-employee")).status).toBe(200);
      expect((await call(handler, "/api/exports/session", "session=tok-employee")).status).toBe(200);
      const refreshed = await handler(get("/api/exports/session", "__Host-session=tok-refresh"));
      const [cookie] = refreshed.headers.getSetCookie();
      expect(cookie).toMatch(/^__Host-session=tok-refresh;/);
      expect(cookie).toContain("Secure");
    } finally {
      await dispose();
    }
  });

  it("fails closed: an endpoint behind Session with no Roles refuses every role", async () => {
    const api = HttpApi.make("closed").add(
      HttpApiGroup.make("g")
        .add(HttpApiEndpoint.get("open", "/open", { success: Schema.String }))
        .middleware(Session),
    );
    const routes = HttpApiBuilder.layer(api).pipe(
      Layer.provide(HttpApiBuilder.group(api, "g", (handlers) => handlers.handle("open", () => Effect.succeed("in")))),
      Layer.provide(SessionLive),
      Layer.provide(Layer.mergeAll(authStub, Layer.succeed(AuthConfig, authConfig(false)))),
      Layer.provide(HttpServer.layerServices),
    );
    const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
    try {
      for (const token of ["tok-employee", "tok-finance", "tok-operator"]) {
        const answer = await call(handler, "/open", `session=${token}`);
        expect([answer.status, answer.tag], token).toEqual([403, "RoleRefused"]);
      }
      expect((await call(handler, "/open")).status).toBe(401);
    } finally {
      await dispose();
    }
  });

  it("sign-out answers 204 and expires the cookie", async () => {
    const { handler, dispose } = handlerFor();
    try {
      const response = await handler(
        new Request("http://localhost/api/auth/sign-out", {
          method: "POST",
          headers: { cookie: "session=tok-employee" },
        }),
      );
      expect(response.status).toBe(204);
      const [cookie] = response.headers.getSetCookie();
      expect(cookie).toMatch(/^session=;/);
      expect(cookie).toContain("Path=/");
      expect(cookie).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/);
    } finally {
      await dispose();
    }
  });
});

const configs = Layer.mergeAll(
  Layer.succeed(ServerConfig, {
    port: 0,
    host: "127.0.0.1",
    publicOrigin: Option.none(),
    corsOrigins: [],
    corsMaxAge: 0,
  }),
  Layer.succeed(AuthConfig, authConfig(false)),
  Layer.succeed(ClusterConfig, {
    pollIntervalMillis: 1000,
    retentionDays: 7,
    poolSize: 1,
    runnerHost: "127.0.0.1",
    runnerPort: 34431,
  }),
  Layer.succeed(DbConfig, { url: Redacted.make("postgres://unused"), poolSize: 1, statementTimeoutMillis: 1000 }),
  Layer.succeed(OtelConfig, {
    endpoint: "http://unused",
    serviceName: "server-test",
    serviceVersion: "0.0.0",
    deploymentEnvironment: "test",
    metricExportIntervalMs: 5000,
    exportEnabled: false,
  }),
);

/** A `Db` whose every member dies: the composition queries nothing while it is built. */
const unreachableDb = new Proxy(
  {},
  { get: () => () => Effect.die(new Error("the composition test has no database")) },
) as Db["Service"];

/** The server's composition with no database, a fixed Calendar (with `mode`, or none), Bun on an ephemeral port. */
const serverIn = (mode: Mode | undefined, listened: { count: number }) =>
  composeServer({
    config: configs,
    observability: Layer.empty,
    db: Layer.succeed(Db, unreachableDb),
    calendar: Calendar.fixed(WorkingDay.make(0), mode === undefined ? undefined : { mode, anchorDate: "2026-12-01" }),
    auth: authStub,
    client: WorkflowTestLive,
    listener: (config) => {
      listened.count += 1;
      return bunListener(config);
    },
  });

describe("the server's composition", () => {
  it.effect("REQ-384: the server's Pack is the receipt pack itself, the same value the worker provides", () => {
    const listened = { count: 0 };
    return Effect.gen(function* () {
      const pack = yield* Pack;
      expect(pack).toBe(receiptPack);
      expect(listened.count).toBe(1);
    }).pipe(Effect.provide(serverIn("simulation", listened)));
  });

  it.effect("refuses to listen on a database with no mode: SettingsUnavailable, no listener built", () => {
    const listened = { count: 0 };
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(Effect.provide(Effect.asVoid(Pack), serverIn(undefined, listened)));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) expect(String(exit.cause)).toContain("SettingsUnavailable");
      expect(listened.count).toBe(0);
    });
  });
});
