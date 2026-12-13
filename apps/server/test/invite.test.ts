/**
 * Sign-in by invite link (story 105, REQ-616, REQ-621 to REQ-626, AD-25 rule 6, INV-17), with no database: the API's
 * routes with the real auth group, the real `@kernel/auth` services over in-memory repositories and the real token
 * codec, driven in the test's own fiber so the throttle's window and the sessions' ends run on `TestClock`. Every log
 * line is captured. Also: both sign-in endpoints take a JSON body only, and no CORS header is ever sent.
 *
 * The session secret is random per run. Addresses are from the documentation ranges (RFC 5737).
 */
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "@effect/vitest";
import { AuthService } from "@kernel/auth/AuthService";
import { issueInvite } from "@kernel/auth/invite/inviteToken";
import { PasswordHasher } from "@kernel/auth/primitives/PasswordHasher";
import { TokenCodec } from "@kernel/auth/primitives/TokenCodec";
import { type SessionRow, SessionsRepo } from "@kernel/auth/repo/SessionsRepo";
import { type UserCredential, UsersRepo } from "@kernel/auth/repo/UsersRepo";
import { CredentialsService } from "@kernel/auth/service/CredentialsService";
import { SessionManager } from "@kernel/auth/service/SessionManager";
import { UserSeeder } from "@kernel/auth/service/UserSeeder";
import { AuthConfig } from "@kernel/config/AuthConfig";
import { InviteConfig, type InviteConfigShape } from "@kernel/config/InviteConfig";
import { NotBuiltYet } from "@kernel/domain/errors";
import { Inbox } from "@kernel/kernel/inbox/Inbox";
import { Outbox } from "@kernel/kernel/outbox/Outbox";
import { ReceiptApi } from "@kernel/receipts/api";
import { Effect, Layer, Logger, Option, Redacted, Stream } from "effect";
import {
  HttpEffect,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  type HttpServerResponse,
  HttpServerResponse as Response,
} from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import { TestClock } from "effect/testing";
import { AuthGroupLive } from "../src/auth.js";
import { DecisionGroupLive } from "../src/groups/decision.js";
import { HandOffGroupLive } from "../src/groups/handOff.js";
import { InboxGroupLive } from "../src/groups/inbox.js";
import { RecordExportGroupLive } from "../src/groups/recordExport.js";
import { SessionLive } from "../src/session.js";
import { UpdateHub } from "../src/updates.js";

const SECRET = randomBytes(32).toString("base64url");
const ORIGIN = "https://kernel.example.test";
const START = Date.parse("2026-12-13T10:00:00Z");
const HOUR = 60 * 60;
const DAY = 24 * HOUR;
const A = "203.0.113.10";

const USERS: ReadonlyArray<UserCredential> = [
  {
    user: { id: "0193b6f0-0000-7000-8000-000000000001", name: "ayse.demir", role: "employee", createdAt: new Date(0) },
    passwordHash: "unused",
  },
  {
    user: { id: "0193b6f0-0000-7000-8000-000000000003", name: "mert.kaya", role: "operator", createdAt: new Date(0) },
    passwordHash: "unused",
  },
];

const ON: InviteConfigShape = { enabled: true, notBefore: Option.none(), publicOrigin: Option.some(ORIGIN) };

/** The real auth services over in-memory repositories; every password is wrong. */
const authOver = (sessions: Map<string, SessionRow>) => {
  let next = 0;
  const sessionsRepo = SessionsRepo.of({
    insert: (input) =>
      Effect.sync(() => {
        const row: SessionRow = { id: `session-${++next}`, ...input };
        sessions.set(row.id, row);
        return row;
      }),
    findLiveByDigest: (digest) =>
      Effect.sync(() => Option.fromNullishOr([...sessions.values()].find((row) => row.tokenHash === digest))),
    touch: (id, expiresAt) =>
      Effect.sync(() => {
        const row = sessions.get(id);
        if (row !== undefined) sessions.set(id, { ...row, expiresAt });
      }),
    deleteExpiredByDigest: () => Effect.succeed(false),
    deleteById: (id) => Effect.sync(() => sessions.delete(id)),
    deleteAllForUser: () => Effect.succeed(0),
  });
  const usersRepo = UsersRepo.of({
    findByName: (name) =>
      Effect.sync(() => Option.fromNullishOr(USERS.find((u) => u.user.name.toLowerCase() === name.toLowerCase()))),
    findById: (id) =>
      Effect.sync(() => Option.map(Option.fromNullishOr(USERS.find((u) => u.user.id === id)), (u) => u.user)),
    insert: () => Effect.die("unused"),
    updatePasswordHash: () => Effect.die("unused"),
  });
  const config = Layer.succeed(AuthConfig, {
    secret: Redacted.make(SECRET),
    sessionIdleSeconds: 604800,
    sessionAbsoluteSeconds: 2592000,
    sessionUpdateAgeSeconds: 86400,
    sessionFreshAgeSeconds: 900,
    argon2MemoryCost: 8192,
    argon2TimeCost: 1,
    argon2Parallelism: 1,
    hashConcurrency: 1,
    cookieSecure: false,
  });
  const base = Layer.mergeAll(
    Layer.succeed(SessionsRepo, sessionsRepo),
    Layer.succeed(UsersRepo, usersRepo),
    Layer.succeed(
      PasswordHasher,
      PasswordHasher.of({
        hash: () => Effect.die("unused"),
        verify: () => Effect.succeed({ valid: false, needsRehash: false }),
        dummyVerify: Effect.void,
      }),
    ),
    TokenCodec.layer,
  ).pipe(Layer.provideMerge(config));
  const manager = SessionManager.layer.pipe(Layer.provideMerge(base));
  const credentials = CredentialsService.layer.pipe(Layer.provide(UserSeeder.layer), Layer.provideMerge(manager));
  return AuthService.layer.pipe(Layer.provideMerge(credentials));
};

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
          })
        : Effect.fail(new NotBuiltYet())) as never,
  }),
);

interface Answer {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

interface Sent {
  readonly method?: string;
  readonly path?: string;
  /** A string or bytes; bytes go out with no content type of their own. */
  readonly body?: string | Uint8Array<ArrayBuffer>;
  /** `null`: no content-type header at all. */
  readonly contentType?: string | null;
  readonly peer?: string;
  readonly forwarded?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

/** The routes as one function from a request to its answer, built in the calling fiber (its clock is `TestClock`). */
const server = (invites: InviteConfigShape = ON) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const sessions = new Map<string, SessionRow>();
    const routes = HttpApiBuilder.layer(ReceiptApi).pipe(
      Layer.provide(
        Layer.mergeAll(AuthGroupLive, InboxGroupLive, DecisionGroupLive, HandOffGroupLive, RecordExportGroupLive),
      ),
      Layer.provide(SessionLive),
      Layer.provide(
        Layer.mergeAll(
          authOver(sessions),
          outboxStub,
          Layer.succeed(InviteConfig, invites),
          Layer.succeed(Inbox, Inbox.of({ accept: () => Effect.die("unused") })),
          Layer.succeed(UpdateHub, UpdateHub.of({ notifications: Stream.never })),
        ),
      ),
      Layer.provide(HttpServer.layerServices),
    );
    const app = yield* HttpRouter.toHttpEffect(routes);
    const send = (sent: Sent) =>
      Effect.gen(function* () {
        let response: HttpServerResponse.HttpServerResponse | undefined;
        const handled = HttpEffect.toHandled(app, (_request, r) =>
          Effect.sync(() => {
            response = r;
          }),
        );
        const headers = new Headers(sent.headers);
        if (sent.forwarded !== undefined) headers.set("x-forwarded-for", sent.forwarded);
        const method = sent.method ?? "POST";
        const web = new Request(`http://localhost${sent.path ?? "/api/auth/invite"}`, {
          method,
          headers,
          ...(sent.body === undefined ? {} : { body: sent.body }),
        });
        // A string body makes `Request` add `text/plain`; set or drop the header as the case asks.
        if (sent.contentType === null) web.headers.delete("content-type");
        else if (sent.body !== undefined) web.headers.set("content-type", sent.contentType ?? "application/json");
        const request = HttpServerRequest.fromWeb(web).modify({ remoteAddress: Option.some(sent.peer ?? A) });
        // A Schema failure or an unknown route is still answered (400, 404) and then reported as the effect's failure.
        yield* Effect.exit(Effect.scoped(Effect.provideService(handled, HttpServerRequest.HttpServerRequest, request)));
        if (response === undefined) return yield* Effect.die("no response");
        const out = Response.toWeb(response);
        const body = yield* Effect.promise(() => out.text());
        return { status: out.status, headers: Object.fromEntries(out.headers), body } satisfies Answer;
      });
    const invite = (token: string, peer: string = A) => send({ body: JSON.stringify({ token }), peer });
    const signIn = (name: string, password: string, peer: string = A) =>
      send({ path: "/api/auth/sign-in", body: JSON.stringify({ name, password }), peer });
    return { send, invite, signIn, sessions };
  });

/** A token as the CLI issues it, at the test clock's time. */
const tokenFor = (user: string, overrides: Partial<Parameters<typeof issueInvite>[0]> = {}) => {
  const issuedAt = Math.floor(START / 1000);
  const issued = issueInvite({
    secret: SECRET,
    origin: ORIGIN,
    user,
    label: "Interviewer A",
    issuedAt,
    expiresAt: issuedAt + 7 * DAY,
    ...overrides,
  });
  if (Option.isNone(issued)) throw new Error("not issued");
  return issued.value;
};

const REFUSED = JSON.stringify({ _tag: "SignInRefused" });

const cookieOf = (answer: Answer) => {
  const header = answer.headers["set-cookie"] ?? "";
  const value = header.split(";")[0]?.split("=")[1] ?? "";
  const expires = /Expires=([^;]+)/i.exec(header)?.[1];
  return { header, value, expires: expires === undefined ? undefined : Date.parse(expires) };
};

describe("a good token (REQ-621, REQ-622)", () => {
  it.effect("an employee and an operator get 200, the session export with their role, a cookie of 12 hours", () =>
    Effect.gen(function* () {
      const s = yield* server();
      for (const [name, role] of [
        ["ayse.demir", "employee"],
        ["mert.kaya", "operator"],
      ] as const) {
        const answer = yield* s.invite(tokenFor(name));
        expect(answer.status).toBe(200);
        expect(JSON.parse(answer.body)).toMatchObject({ _tag: "session", role });
        const cookie = cookieOf(answer);
        expect(cookie.header).toContain("HttpOnly");
        expect(cookie.header).toContain("SameSite=Lax");
        expect(cookie.expires).toBe(START + 12 * HOUR * 1000);
      }
      // The column holds the fixed end; created_at is the real time of creation.
      for (const row of s.sessions.values()) {
        expect(row.createdAt.getTime()).toBe(START);
        expect(row.absoluteExpiresAt?.getTime()).toBe(START + 12 * HOUR * 1000);
      }
    }),
  );

  it.effect("the same token twice gives two sessions", () =>
    Effect.gen(function* () {
      const s = yield* server();
      const token = tokenFor("ayse.demir");
      const first = yield* s.invite(token);
      const second = yield* s.invite(token);
      expect([first.status, second.status]).toEqual([200, 200]);
      expect(cookieOf(first).value).not.toBe(cookieOf(second).value);
      expect(s.sessions.size).toBe(2);
    }),
  );

  it.effect("the session is never refreshed past its 12-hour end, and is refused after it", () =>
    Effect.gen(function* () {
      const s = yield* server();
      const answer = yield* s.invite(tokenFor("ayse.demir"));
      const cookie = `session=${cookieOf(answer).value}`;
      const read = () => s.send({ method: "GET", path: "/api/exports/session", headers: { cookie } });

      yield* TestClock.adjust("11 hours");
      const later = yield* read();
      expect(later.status).toBe(200);
      // A refresh would set a later cookie; none moves past the end.
      const moved = cookieOf(later).expires;
      expect(moved === undefined || moved <= START + 12 * HOUR * 1000).toBe(true);
      expect([...s.sessions.values()][0]?.expiresAt.getTime()).toBe(START + 12 * HOUR * 1000);

      yield* TestClock.adjust("1 hour");
      const after = yield* read();
      expect(after.status).toBe(401);
      expect(JSON.parse(after.body)).toEqual({ _tag: "NoSession" });
    }),
  );

  it.effect("a sign-in session (no fixed end) is refreshed as before", () =>
    Effect.gen(function* () {
      const auth = yield* AuthService;
      yield* TestClock.setTime(START);
      const manager = yield* SessionManager;
      const created = yield* manager.create(USERS[0]?.user.id ?? "");
      yield* TestClock.adjust("2 days");
      const validated = yield* auth.authenticate(created.token);
      expect(Option.getOrUndefined(validated.refreshedTo)?.getTime()).toBe(START + 2 * DAY * 1000 + 604800 * 1000);
    }).pipe(Effect.provide(authOver(new Map()))),
  );
});

describe("refused exactly as a failed sign-in is (REQ-616, REQ-623)", () => {
  it.effect("tampered, expired, other origin, unknown user, before not-before, switch off: one answer", () =>
    Effect.gen(function* () {
      const issuedAt = Math.floor(START / 1000);
      const good = tokenFor("ayse.demir");
      const tampered = `${good.slice(0, 10)}${good[10] === "A" ? "B" : "A"}${good.slice(11)}`;
      const cases: ReadonlyArray<readonly [string, InviteConfigShape]> = [
        [tampered, ON],
        [tokenFor("ayse.demir", { issuedAt: issuedAt - 8 * DAY, expiresAt: issuedAt - DAY }), ON],
        [tokenFor("ayse.demir", { origin: "https://live.kernel.example.test" }), ON],
        [tokenFor("nobody.here"), ON],
        [good, { ...ON, notBefore: Option.some(new Date(START + 1000)) }],
        [good, { ...ON, enabled: false }],
      ];
      // The control: a failed sign-in through the same routes.
      const failed = yield* (yield* server()).signIn("ayse.demir", "wrong-password");
      expect(failed.status).toBe(401);
      expect(failed.body).toBe(REFUSED);
      for (const [token, config] of cases) {
        const s = yield* server(config);
        const answer = yield* s.invite(token);
        expect(answer).toEqual(failed);
        expect(answer.headers["set-cookie"]).toBeUndefined();
        expect(s.sessions.size).toBe(0);
      }
      // Control for the switch: the same good token is taken when it is on.
      expect((yield* (yield* server()).invite(good)).status).toBe(200);
    }),
  );

  it.effect("twenty refused tokens from one address: the 21st, even a good one, is 429 with Retry-After", () =>
    Effect.gen(function* () {
      const s = yield* server({ ...ON, enabled: false });
      for (let i = 0; i < 20; i++) expect((yield* s.invite(`bad.${i}`)).status).toBe(401);
      const throttled = yield* s.invite(tokenFor("ayse.demir"));
      expect(throttled.status).toBe(429);
      expect(throttled.headers["retry-after"]).toBe("900");
      expect(throttled.body).toBe(JSON.stringify({ _tag: "SignInThrottled" }));
      // The same address rule as sign-in: a sign-in from there is throttled too; another address is not.
      expect((yield* s.signIn("ayse.demir", "any-password")).status).toBe(429);
      expect((yield* s.invite("bad", "203.0.113.20")).status).toBe(401);
    }),
  );

  it.effect("refused tokens and failed sign-ins share the address count", () =>
    Effect.gen(function* () {
      const s = yield* server();
      for (let i = 0; i < 10; i++) expect((yield* s.signIn(`someone.${i}`, "wrong")).status).toBe(401);
      for (let i = 0; i < 10; i++) expect((yield* s.invite(`bad.${i}`)).status).toBe(401);
      expect((yield* s.invite(tokenFor("ayse.demir"))).status).toBe(429);
      yield* TestClock.adjust("15 minutes");
      expect((yield* s.invite(tokenFor("ayse.demir"))).status).toBe(200);
    }),
  );
});

describe("logging (REQ-626)", () => {
  it.effect("one good and one bad use: the user and the label once; no token, nor its payload, anywhere", () => {
    const lines: Array<string> = [];
    const logger = Logger.layer([Logger.map(Logger.formatLogFmt, (line) => void lines.push(line))]);
    return Effect.gen(function* () {
      const s = yield* server();
      const good = tokenFor("mert.kaya", { label: "Panel B" });
      const bad = tokenFor("ayse.demir", { origin: "https://elsewhere.example" });
      const answers = [
        yield* s.invite(good),
        yield* s.invite(bad),
        // Payloads that fail the Schema: never reach the handler, never echoed.
        yield* s.send({ body: JSON.stringify({ token: 5 }) }),
        yield* s.send({ body: JSON.stringify({ token: [bad] }) }),
        yield* s.send({ body: JSON.stringify({ token: { value: bad } }) }),
      ];
      expect(answers.map((a) => a.status)).toEqual([200, 401, 400, 400, 400]);

      const used = lines.filter((line) => line.includes("invite sign-in"));
      expect(used).toHaveLength(1);
      expect(used[0]).toContain("user=mert.kaya");
      expect(used[0]).toContain("Panel B");
      expect(used[0]).toContain("expiresAt=");
      const everything = [...lines, ...answers.map((a) => `${a.body} ${JSON.stringify(a.headers)}`)].join("\n");
      for (const token of [good, bad]) {
        const [payload, mac] = token.split(".") as [string, string];
        for (const piece of [token, payload, mac, payload.slice(0, 16), mac.slice(0, 16)]) {
          expect(everything).not.toContain(piece);
        }
      }
    }).pipe(Effect.provide(logger));
  });
});

describe("a JSON body only (AD-25 rule 6, architect's condition 2)", () => {
  const paths = ["/api/auth/sign-in", "/api/auth/invite"] as const;
  const body = (path: string) =>
    path.endsWith("invite")
      ? JSON.stringify({ token: tokenFor("ayse.demir") })
      : JSON.stringify({ name: "ayse.demir", password: "x" });

  it.effect("text/plain (a JSON-shaped body), a form and multipart are the framework's 415, with no cookie", () =>
    Effect.gen(function* () {
      const s = yield* server();
      for (const path of paths) {
        for (const contentType of [
          "text/plain;charset=UTF-8",
          "application/x-www-form-urlencoded",
          "multipart/form-data; boundary=x",
        ]) {
          const answer = yield* s.send({ path, body: body(path), contentType });
          expect(answer.status, `${path} ${contentType}`).toBe(415);
          expect(answer.headers["set-cookie"]).toBeUndefined();
        }
      }
      expect(s.sessions.size).toBe(0);
    }),
  );

  it.effect("no content type at all is refused by the handler, 401 SignInRefused, not counted", () =>
    Effect.gen(function* () {
      const s = yield* server();
      for (const path of paths) {
        for (let i = 0; i < 25; i++) {
          const answer = yield* s.send({ path, body: new TextEncoder().encode(body(path)), contentType: null });
          expect(answer.status).toBe(401);
          expect(answer.body).toBe(REFUSED);
          expect(answer.headers["set-cookie"]).toBeUndefined();
        }
      }
      expect(s.sessions.size).toBe(0);
      // Not charged: fifty of them leave the address free, and the same token with a JSON type signs in.
      expect((yield* s.invite(tokenFor("ayse.demir"))).status).toBe(200);
    }),
  );

  it.effect("no CORS: a cross-origin request and a preflight get no access-control-allow-* header", () =>
    Effect.gen(function* () {
      const s = yield* server();
      for (const path of paths) {
        const answers = [
          yield* s.send({ path, body: body(path), headers: { origin: "https://elsewhere.example" } }),
          yield* s.send({
            path,
            method: "OPTIONS",
            headers: {
              origin: "https://elsewhere.example",
              "access-control-request-method": "POST",
              "access-control-request-headers": "content-type",
            },
          }),
        ];
        for (const answer of answers) {
          expect(Object.keys(answer.headers).filter((h) => h.startsWith("access-control-"))).toEqual([]);
        }
      }
    }),
  );
});
