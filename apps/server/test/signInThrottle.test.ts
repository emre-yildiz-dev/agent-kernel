/**
 * Failed sign-ins are throttled (story 96, REQ-577 to REQ-580, AD-17, AD-25 rule 6), with no database: the API's
 * routes with the real auth group and its memory-store `RateLimiter`, driven in the test's own fiber so the window
 * runs on `TestClock` (no real waiting). `@kernel/auth` is a stub that knows one user and counts its sign-in calls.
 *
 * Addresses are from the documentation ranges (RFC 5737, RFC 3849).
 */
import { describe, expect, it } from "@effect/vitest";
import { AuthService } from "@kernel/auth/AuthService";
import { SessionRefused, SignInRefused } from "@kernel/auth/errors";
import { AuthConfig } from "@kernel/config/AuthConfig";
import { SignInThrottled } from "@kernel/domain/api/errors";
import { NotBuiltYet } from "@kernel/domain/errors";
import { Inbox } from "@kernel/kernel/inbox/Inbox";
import { Outbox } from "@kernel/kernel/outbox/Outbox";
import { ReceiptApi } from "@kernel/receipts/api";
import { Effect, Layer, Option, Redacted, Schema, Stream } from "effect";
import {
  HttpEffect,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  type HttpServerResponse,
  HttpServerResponse as Response,
} from "effect/http";
import { HttpApiBuilder, OpenApi } from "effect/http-api";
import { TestClock } from "effect/testing";
import { AuthGroupLive, clientAddressOf, countedClientOf } from "../src/auth.js";
import { DecisionGroupLive } from "../src/groups/decision.js";
import { HandOffGroupLive } from "../src/groups/handOff.js";
import { InboxGroupLive } from "../src/groups/inbox.js";
import { RecordExportGroupLive } from "../src/groups/recordExport.js";
import { SessionLive } from "../src/session.js";
import { UpdateHub } from "../src/updates.js";

const KNOWN = "ayse.demir";
const OTHER_KNOWN = "can.yilmaz";
const PASSWORD = "correct-horse-battery-staple";
const A = "203.0.113.10";
const B = "203.0.113.20";

/** How many times the stub was asked to check a password. */
let signInCalls = 0;

const authStub = Layer.succeed(
  AuthService,
  AuthService.of({
    signIn: ({ name, password }) =>
      Effect.suspend(() => {
        signInCalls++;
        return (name === KNOWN || name === OTHER_KNOWN) && password === PASSWORD
          ? Effect.succeed({
              token: `tok-${name}`,
              session: { id: `session-${name}`, expiresAt: new Date("2030-01-01T00:00:00Z") },
              principal: { userId: "0193b6f0-0000-7000-8000-000000000001", name, role: "employee" as const },
            })
          : Effect.fail(new SignInRefused());
      }),
    signInByInvite: () => Effect.fail(new SignInRefused()),
    authenticate: () => Effect.fail(new SessionRefused()),
    signOut: () => Effect.succeed(true),
    seedUser: () => Effect.die("unused"),
  }),
);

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
            questionsPerDay: 30,
          })
        : Effect.fail(new NotBuiltYet())) as never,
  }),
);

const services = Layer.mergeAll(
  authStub,
  outboxStub,
  Layer.succeed(Inbox, Inbox.of({ accept: () => Effect.die("unused") })),
  Layer.succeed(UpdateHub, UpdateHub.of({ notifications: Stream.never })),
  Layer.succeed(AuthConfig, {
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
  }),
);

const routes = HttpApiBuilder.layer(ReceiptApi).pipe(
  Layer.provide(
    Layer.mergeAll(AuthGroupLive, InboxGroupLive, DecisionGroupLive, HandOffGroupLive, RecordExportGroupLive),
  ),
  Layer.provide(SessionLive),
  Layer.provide(services),
  Layer.provide(HttpServer.layerServices),
);

interface Answer {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/**
 * The routes as one function from a sign-in to its answer, built in the calling fiber (its clock is `TestClock`).
 * `peer` is the connection's address; `forwarded` an `X-Forwarded-For` header.
 */
const server = Effect.gen(function* () {
  signInCalls = 0;
  const app = yield* HttpRouter.toHttpEffect(routes);
  return (name: string, password: string, peer: string | undefined, forwarded?: string) =>
    Effect.gen(function* () {
      let sent: HttpServerResponse.HttpServerResponse | undefined;
      const handled = HttpEffect.toHandled(app, (_request, response) =>
        Effect.sync(() => {
          sent = response;
        }),
      );
      const request = HttpServerRequest.fromWeb(
        new Request("http://localhost/api/auth/sign-in", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(forwarded === undefined ? {} : { "x-forwarded-for": forwarded }),
          },
          body: JSON.stringify({ name, password }),
        }),
      ).modify({ remoteAddress: peer === undefined ? Option.none() : Option.some(peer) });
      yield* Effect.scoped(Effect.provideService(handled, HttpServerRequest.HttpServerRequest, request));
      if (sent === undefined) return yield* Effect.die("no response");
      const web = Response.toWeb(sent);
      const body = yield* Effect.promise(() => web.text());
      return { status: web.status, headers: Object.fromEntries(web.headers), body } satisfies Answer;
    });
});

const THROTTLED_BODY = JSON.stringify({ _tag: "SignInThrottled" });

describe("five failures for one name from one address (REQ-577)", () => {
  it.effect("refuse that pair, even with the right password, until the window passes; another address signs in", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const signIn = yield* server;
        for (let i = 0; i < 5; i++) expect((yield* signIn(KNOWN, "wrong-password", A)).status).toBe(401);
        const calls = signInCalls;

        const refused = yield* signIn(KNOWN, PASSWORD, A);
        expect(refused.status).toBe(429);
        expect(refused.body).toBe(THROTTLED_BODY);
        expect(refused.headers["retry-after"]).toBe("900");
        expect(refused.headers["set-cookie"]).toBeUndefined();
        // Refused before any password check.
        expect(signInCalls).toBe(calls);

        // No limit on the name alone: another address signs in as that name.
        expect((yield* signIn(KNOWN, PASSWORD, B)).status).toBe(200);
        // Another name from the first address is not limited by this pair.
        expect((yield* signIn(OTHER_KNOWN, PASSWORD, A)).status).toBe(200);

        yield* TestClock.adjust("10 minutes");
        const later = yield* signIn(KNOWN, PASSWORD, A);
        expect([later.status, later.headers["retry-after"]]).toEqual([429, "300"]);

        yield* TestClock.adjust("5 minutes");
        expect((yield* signIn(KNOWN, PASSWORD, A)).status).toBe(200);
      }),
    ),
  );

  it.effect("a change of the name's case counts against the same pair", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const signIn = yield* server;
        for (const name of ["ayse.demir", "Ayse.demir", "AYSE.DEMIR", "ayse.Demir", "aYse.demir"]) {
          expect((yield* signIn(name, "wrong-password", A)).status).toBe(401);
        }
        expect((yield* signIn(KNOWN, PASSWORD, A)).status).toBe(429);
        expect((yield* signIn("AYSE.Demir", PASSWORD, A)).status).toBe(429);
      }),
    ),
  );

  it.effect("four failures do not throttle, and a success from another address resets nothing", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const signIn = yield* server;
        for (let i = 0; i < 4; i++) expect((yield* signIn(KNOWN, "wrong-password", A)).status).toBe(401);
        expect((yield* signIn(KNOWN, PASSWORD, B)).status).toBe(200);
        expect((yield* signIn(KNOWN, PASSWORD, A)).status).toBe(200);
        expect((yield* signIn(KNOWN, "wrong-password", A)).status).toBe(401);
        expect((yield* signIn(KNOWN, PASSWORD, A)).status).toBe(429);
      }),
    ),
  );
});

describe("twenty failures from one address (REQ-578)", () => {
  it.effect("refuse every sign-in from that address until the window passes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const signIn = yield* server;
        for (let i = 0; i < 19; i++) expect((yield* signIn(`someone.${i}`, "wrong-password", A)).status).toBe(401);
        expect((yield* signIn(KNOWN, PASSWORD, A)).status).toBe(200);
        expect((yield* signIn("someone.19", "wrong-password", A)).status).toBe(401);

        const refused = yield* signIn(KNOWN, PASSWORD, A);
        expect([refused.status, refused.headers["retry-after"], refused.body]).toEqual([429, "900", THROTTLED_BODY]);
        expect((yield* signIn(OTHER_KNOWN, PASSWORD, B)).status).toBe(200);

        yield* TestClock.adjust("15 minutes");
        expect((yield* signIn(KNOWN, PASSWORD, A)).status).toBe(200);
      }),
    ),
  );
});

describe("one answer for a throttled sign-in (REQ-579)", () => {
  it.effect("a known and an unknown name get the same status, headers and body, byte for byte", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const signIn = yield* server;
        for (const name of [KNOWN, "nobody.here"]) {
          for (let i = 0; i < 5; i++) expect((yield* signIn(name, "wrong-password", A)).status).toBe(401);
        }
        yield* TestClock.adjust("1 minute");
        const known = yield* signIn(KNOWN, PASSWORD, A);
        const unknown = yield* signIn("nobody.here", PASSWORD, A);
        expect(known.status).toBe(429);
        expect(known.headers["retry-after"]).toBe("840");
        expect(unknown).toEqual(known);
      }),
    ),
  );

  it("is declared on the sign-in endpoint as 429", () => {
    const spec = OpenApi.fromApi(ReceiptApi);
    const path = Object.keys(spec.paths).find((p) => p.endsWith("/auth/sign-in"));
    const responses = (spec.paths as Record<string, { post?: { responses: Record<string, unknown> } }>)[path ?? ""]
      ?.post?.responses;
    expect(JSON.stringify(responses?.["429"] ?? null)).toContain("SignInThrottled");
    // Field-free: it encodes to its tag alone.
    expect(Schema.encodeSync(SignInThrottled)(new SignInThrottled())).toEqual({ _tag: "SignInThrottled" });
  });
});

describe("the client address behind the proxy (REQ-580)", () => {
  it.effect("a forged X-Forwarded-For from a peer that is not the local proxy is ignored", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const signIn = yield* server;
        for (let i = 0; i < 5; i++) {
          expect((yield* signIn(KNOWN, "wrong-password", A, `198.51.100.${i}`)).status).toBe(401);
        }
        expect((yield* signIn(KNOWN, PASSWORD, A, "198.51.100.99")).status).toBe(429);
        expect((yield* signIn(KNOWN, PASSWORD, A)).status).toBe(429);
      }),
    ),
  );

  it.effect("the local proxy's forwarded address is the one counted", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const signIn = yield* server;
        for (let i = 0; i < 5; i++) {
          expect((yield* signIn(KNOWN, "wrong-password", "127.0.0.1", "198.51.100.1")).status).toBe(401);
        }
        expect((yield* signIn(KNOWN, PASSWORD, "127.0.0.1", "198.51.100.1")).status).toBe(429);
        expect((yield* signIn(KNOWN, PASSWORD, "::ffff:127.0.0.1", "198.51.100.1")).status).toBe(429);
        // Another client behind the same proxy, and the proxy's own address, are not throttled.
        expect((yield* signIn(KNOWN, PASSWORD, "127.0.0.1", "198.51.100.2")).status).toBe(200);
        expect((yield* signIn(KNOWN, PASSWORD, "127.0.0.1")).status).toBe(200);
      }),
    ),
  );

  it("takes the last forwarded entry from a loopback peer only", () => {
    const request = (peer: string | undefined, forwarded?: string) =>
      HttpServerRequest.fromWeb(
        new Request("http://localhost/", forwarded === undefined ? {} : { headers: { "x-forwarded-for": forwarded } }),
      ).modify({ remoteAddress: peer === undefined ? Option.none() : Option.some(peer) });
    expect(clientAddressOf(request(A, "198.51.100.1"))).toBe(A);
    expect(clientAddressOf(request("127.0.0.1", "6.6.6.6, 198.51.100.1"))).toBe("198.51.100.1");
    expect(clientAddressOf(request("::1", "198.51.100.1"))).toBe("198.51.100.1");
    expect(clientAddressOf(request("::ffff:127.0.0.1", " [2001:db8::1] "))).toBe("2001:db8::1");
    expect(clientAddressOf(request("127.0.0.1", "not-an-address"))).toBe("127.0.0.1");
    expect(clientAddressOf(request("::ffff:203.0.113.10"))).toBe(A);
    expect(clientAddressOf(request(undefined, "198.51.100.1"))).toBe("unknown");
  });
});

describe("an IPv6 client is counted by its /64 (REQ-583)", () => {
  // The same /64, differing in the first bit after the prefix; and the next /64, differing only in the fourth group.
  const SAME_64 = ["2001:db8:1:2::1", "2001:db8:1:2:8000::1", "2001:db8:1:2:ffff:ffff:ffff:fffe"] as const;
  const NEXT_64 = "2001:db8:1:3::1";

  it.effect("failures from two addresses in one /64 share a count; an address in another /64 has its own", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const signIn = yield* server;
        for (let i = 0; i < 5; i++) {
          expect((yield* signIn(KNOWN, "wrong-password", SAME_64[i % 2])).status).toBe(401);
        }
        expect((yield* signIn(KNOWN, PASSWORD, SAME_64[2])).status).toBe(429);
        expect((yield* signIn(KNOWN, PASSWORD, NEXT_64)).status).toBe(200);
      }),
    ),
  );

  it.effect("twenty failures across one /64 refuse every address of it, behind the local proxy too", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const signIn = yield* server;
        for (let i = 0; i < 20; i++) {
          expect((yield* signIn(`someone.${i}`, "wrong-password", "::1", `2001:db8:1:2::${i + 1}`)).status).toBe(401);
        }
        expect((yield* signIn(KNOWN, PASSWORD, "::1", SAME_64[1])).status).toBe(429);
        expect((yield* signIn(KNOWN, PASSWORD, SAME_64[2])).status).toBe(429);
        expect((yield* signIn(KNOWN, PASSWORD, "127.0.0.1", NEXT_64)).status).toBe(200);
      }),
    ),
  );

  it.effect("an IPv4 client is counted by its whole address, and an IPv4-mapped one as that IPv4 address", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const signIn = yield* server;
        for (let i = 0; i < 5; i++) {
          const mapped = i % 2 === 0 ? "::ffff:192.0.2.10" : "192.0.2.10";
          expect((yield* signIn(KNOWN, "wrong-password", mapped)).status).toBe(401);
        }
        expect((yield* signIn(KNOWN, PASSWORD, "192.0.2.10")).status).toBe(429);
        expect((yield* signIn(KNOWN, PASSWORD, "127.0.0.1", "::ffff:192.0.2.10")).status).toBe(429);
        // Neither a neighbour in the same /24 nor another mapped address shares the count.
        expect((yield* signIn(KNOWN, PASSWORD, "192.0.2.11")).status).toBe(200);
        expect((yield* signIn(KNOWN, PASSWORD, "::ffff:192.0.2.12")).status).toBe(200);
      }),
    ),
  );

  it("masks only the trusted address", () => {
    const request = (peer: string | undefined, forwarded?: string) =>
      HttpServerRequest.fromWeb(
        new Request("http://localhost/", forwarded === undefined ? {} : { headers: { "x-forwarded-for": forwarded } }),
      ).modify({ remoteAddress: peer === undefined ? Option.none() : Option.some(peer) });
    expect(countedClientOf(request("2001:db8:1:2:8000::1"))).toBe("2001:db8:1:2::/64");
    expect(countedClientOf(request("2001:db8:1:3::1", "198.51.100.1"))).toBe("2001:db8:1:3::/64");
    expect(countedClientOf(request("::1", "2001:db8:1:2:ffff:ffff:ffff:fffe"))).toBe("2001:db8:1:2::/64");
    expect(countedClientOf(request("127.0.0.1", " [2001:db8:1:2::1] "))).toBe("2001:db8:1:2::/64");
    expect(countedClientOf(request("::ffff:192.0.2.10"))).toBe("192.0.2.10");
    expect(countedClientOf(request("127.0.0.1", "::ffff:192.0.2.10"))).toBe("192.0.2.10");
    expect(countedClientOf(request(A))).toBe(A);
    expect(countedClientOf(request("127.0.0.1", "2001:db8:1:4::1, 2001:db8:1:2::9"))).toBe("2001:db8:1:2::/64");
    expect(countedClientOf(request("::1", "not-an-address"))).toBe("::/64");
    expect(countedClientOf(request(undefined, "2001:db8::1"))).toBe("unknown");
  });
});
