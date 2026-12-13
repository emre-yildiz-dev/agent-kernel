/**
 * The server as a process (story 24): every row of the plan's I/O matrix against `src/main.ts` spawned on a fresh
 * database of its own.
 *
 * REQ-130 sign-in, REQ-273 the session cookie and roles, REQ-274 and REQ-478 the session export on a simulation and a
 * live database, REQ-451 the default bind address, REQ-458 the secure cookie under an https `PUBLIC_ORIGIN`, REQ-457
 * and REQ-419 `PORT` and the telemetry switch, INV-17 a payload that names a role or a user, and the boot refusal on
 * a database that was never bootstrapped (logged as its tag only). Story 86: a server that answers and is sent SIGTERM,
 * as systemd stops it, exits 0, not the 130 Effect reports for an interruption.
 *
 * Story 96: failed sign-ins throttled per name and address and per address, alike for known and unknown names
 * (REQ-577 to REQ-579), through the local proxy's forwarded address; a forged header from another peer is in-process.
 *
 * Story 105: invite links as a process (REQ-616, REQ-621, REQ-623 to REQ-626), the not-before revocation across a
 * restart, and for sign-in and invite alike: a JSON body only (415 for another type, 401 for none) and no CORS header.
 *
 * Users are seeded through `@kernel/auth`'s seeder in the bootstrap's transaction, as `apps/cli` does.
 */
import { networkInterfaces } from "node:os";
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { issueInvite } from "@kernel/auth/invite/inviteToken";
import { SeedLive } from "@kernel/auth/SeedLive";
import { UserSeeder } from "@kernel/auth/service/UserSeeder";
import { PasswordHashConfig } from "@kernel/config/PasswordHashConfig";
import type { Db } from "@kernel/db/Db";
import type { ModelReference, Role } from "@kernel/domain/vocabulary";
import type { Price } from "@kernel/kernel/gateway/priceList";
import { packLayer } from "@kernel/kernel/pack";
import { bootstrapDatabase } from "@kernel/kernel/settings/bootstrap";
import { receiptPack } from "@kernel/receipts/pack";
import { dbLayerFor, type FreshDatabase, freshDatabase } from "@kernel/test-utils/freshDatabase";
import { Effect, Layer, Option } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import { type BunChild, killAll, spawnBun } from "./support/processes.js";

const TEST_TIMEOUT = 120_000;
const SECRET = "a-session-secret-of-at-least-32-chars!";
const PASSWORD = "correct-horse-battery-staple";
const ANCHOR = "2026-12-01";

const USERS: ReadonlyArray<{ readonly name: string; readonly role: Role }> = [
  { name: "mert.kaya", role: "operator" },
  { name: "zeynep.arslan", role: "finance" },
  { name: "ayse.demir", role: "employee" },
];

const priced = (reference: ModelReference): Price => ({
  ...reference,
  inputMicroUsdPerMillion: 1,
  outputMicroUsdPerMillion: 1,
  maxOutputTokens: 1_000_000,
});

/** Bootstraps `url` in `mode` with the three users, all with `PASSWORD`. The hasher's settings are the defaults. */
const bootstrap = (url: string, mode: "simulation" | "live") => {
  const provider = mode === "live" ? "bedrock" : "scripted";
  const reference = (modelId: string): ModelReference => ({ provider, modelId });
  const [student, teacher, scoring] = [
    reference("server-student"),
    reference("server-teacher"),
    reference("server-scoring"),
  ];
  const seedUsers = Effect.gen(function* () {
    const seeder = yield* UserSeeder;
    for (const user of USERS) {
      const seeded = yield* seeder.seedUser({ ...user, password: PASSWORD });
      if (Option.isNone(seeded)) return yield* Effect.die(new Error(`seed user ${user.name} exists`));
    }
    return USERS.length;
  });

  const hashConfig = Layer.succeed(PasswordHashConfig, {
    argon2MemoryCost: 65536,
    argon2TimeCost: 3,
    argon2Parallelism: 1,
    hashConcurrency: 4,
  });
  // Typed by hand: `DbServices` names `@effect/sql-pg`'s services, which this app's types do not resolve.
  const db: Layer.Layer<Db, SqlError> = dbLayerFor(url, 1);
  return Effect.runPromise(
    bootstrapDatabase(
      {
        mode,
        anchorDate: ANCHOR,
        student,
        teacher,
        scoring,
        prices: [priced(student), priced(teacher), priced(scoring)],
        users: USERS,
      },
      seedUsers,
    ).pipe(
      Effect.provide(
        Layer.mergeAll(SeedLive.pipe(Layer.provide(hashConfig)), packLayer(receiptPack)).pipe(Layer.provideMerge(db)),
      ),
    ),
  );
};

/** A stand-in OTLP endpoint on a free port: it counts every request it receives and answers 200. */
const otlp = { hits: 0, port: 0, stop: () => {} };

/** A port nothing listens on right now. */
const freePort = (): number => {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = probe.port;
  probe.stop(true);
  return port;
};

/** The server's whole environment; `extra` adds or overrides. No `HOST`: the default is under test. */
const serverEnv = (url: string, port: number, extra: Readonly<Record<string, string>> = {}) => ({
  DATABASE_URL: url,
  AUTH_SECRET: SECRET,
  PORT: String(port),
  TELEMETRY_EXPORT: "false",
  OTEL_ENDPOINT: `http://127.0.0.1:${otlp.port}`,
  OTEL_METRIC_EXPORT_INTERVAL_MS: "1000",
  CLUSTER_POOL_SIZE: "2",
  DB_POOL_SIZE: "2",
  ...extra,
});

interface Running {
  readonly child: BunChild;
  readonly base: string;
}

/** Spawns the server and waits until it answers on 127.0.0.1:`port`, failing with its transcript if it exits. */
const startServer = async (url: string, extra: Readonly<Record<string, string>> = {}): Promise<Running> => {
  const port = freePort();
  const child = spawnBun("server.ts", serverEnv(url, port, extra));
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.ended()) throw new Error(`the server exited before answering\n${child.transcript()}`);
    try {
      await fetch(`${base}/api/exports/session`);
      return { child, base };
    } catch {
      await Bun.sleep(100);
    }
  }
  throw new Error(`the server did not answer\n${child.transcript()}`);
};

const signIn = (base: string, body: unknown) =>
  fetch(`${base}/api/auth/sign-in`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

/** The `name=value` of the response's first Set-Cookie, and the whole header. */
const cookieOf = (response: Response) => {
  const [header] = response.headers.getSetCookie();
  if (header === undefined) throw new Error("no Set-Cookie");
  const pair = header.split(";")[0] ?? "";
  const eq = pair.indexOf("=");
  return { header, name: pair.slice(0, eq), value: pair.slice(eq + 1) };
};

const session = (base: string, cookie?: string) =>
  fetch(`${base}/api/exports/session`, cookie === undefined ? {} : { headers: { cookie } });

let simulation: FreshDatabase;
let live: FreshDatabase;
let unbootstrapped: FreshDatabase;
let server: Running;

beforeAll(async () => {
  const stand = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => {
      otlp.hits += 1;
      return new Response(null, { status: 200 });
    },
  });
  otlp.port = stand.port ?? 0;
  otlp.stop = () => void stand.stop(true);
  [simulation, live, unbootstrapped] = await Promise.all([
    freshDatabase("server_simulation"),
    freshDatabase("server_live"),
    freshDatabase("server_no_bootstrap"),
  ]);
  await Promise.all([bootstrap(simulation.url, "simulation"), bootstrap(live.url, "live")]);
  server = await startServer(simulation.url);
}, TEST_TIMEOUT);

afterAll(async () => {
  await killAll();
  otlp.stop();
  await Promise.all([simulation?.drop(), live?.drop(), unbootstrapped?.drop()]);
}, TEST_TIMEOUT);

/** Kills a server a test started for itself. */
const stopOwn = async (running: Running) => {
  process.kill(running.child.pid, "SIGKILL");
  await running.child.exited;
};

describe("the server process (story 24)", () => {
  it(
    "REQ-130, REQ-274: a seeded finance user signs in: 200, the session cookie, the session export in simulation",
    async () => {
      const response = await signIn(server.base, { name: "zeynep.arslan", password: PASSWORD });
      expect(response.status, server.child.transcript()).toBe(200);
      const cookie = cookieOf(response);
      expect(cookie.name).toBe("session");
      expect(cookie.value.length).toBeGreaterThan(20);
      expect(cookie.header).toContain("HttpOnly");
      expect(cookie.header).toContain("SameSite=Lax");
      expect(cookie.header).toContain("Path=/");
      expect(cookie.header).not.toContain("Secure");
      const body = (await response.json()) as Record<string, unknown>;
      expect(body).toMatchObject({
        _tag: "session",
        name: "zeynep.arslan",
        role: "finance",
        mode: "simulation",
        anchorDate: ANCHOR,
        workingDay: 0,
      });
      // Finance has no question, so no daily limit (story 70).
      expect(body).not.toHaveProperty("questionsPerDay");

      const read = await session(server.base, `session=${cookie.value}`);
      expect(read.status).toBe(200);
      expect(await read.json()).toEqual(body);
    },
    TEST_TIMEOUT,
  );

  it(
    "REQ-130: a wrong password and an unknown name get the same 401 SignInRefused, and no cookie",
    async () => {
      const wrong = await signIn(server.base, { name: "zeynep.arslan", password: "not-the-password!" });
      const unknown = await signIn(server.base, { name: "nobody.here", password: PASSWORD });
      for (const response of [wrong, unknown]) {
        expect(response.status).toBe(401);
        expect(response.headers.getSetCookie()).toEqual([]);
        expect(await response.json()).toEqual({ _tag: "SignInRefused" });
      }
    },
    TEST_TIMEOUT,
  );

  it(
    "INV-17: a sign-in payload naming a role or a user id is ignored; the principal is the users table's",
    async () => {
      const plain = await signIn(server.base, { name: "ayse.demir", password: PASSWORD });
      const own = (await plain.json()) as { readonly userId: string };
      const response = await signIn(server.base, {
        name: "ayse.demir",
        password: PASSWORD,
        role: "operator",
        userId: "0193b6f0-0000-7000-8000-00000000abcd",
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as { readonly userId: string; readonly role: string };
      expect(body.role).toBe("employee");
      expect(body.userId).toBe(own.userId);
      // The roles that may ask get the daily question limit, the seeded setting (story 70).
      expect(body).toHaveProperty("questionsPerDay", 30);
    },
    TEST_TIMEOUT,
  );

  it(
    "REQ-273: no cookie, a tampered one and a signed-out one are 401 NoSession; sign-out is 204 and clears it",
    async () => {
      expect((await session(server.base)).status).toBe(401);
      const signedIn = cookieOf(await signIn(server.base, { name: "mert.kaya", password: PASSWORD }));
      const token = signedIn.value;
      const tampered = `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;
      const refusedTampered = await session(server.base, `session=${tampered}`);
      expect(refusedTampered.status).toBe(401);
      expect(await refusedTampered.json()).toEqual({ _tag: "NoSession" });
      expect((await session(server.base, `session=${token}`)).status).toBe(200);

      const out = await fetch(`${server.base}/api/auth/sign-out`, {
        method: "POST",
        headers: { cookie: `session=${token}` },
      });
      expect(out.status).toBe(204);
      const cleared = cookieOf(out);
      expect(cleared.name).toBe("session");
      expect(cleared.value).toBe("");
      const after = await session(server.base, `session=${token}`);
      expect(after.status).toBe(401);
      expect(await after.json()).toEqual({ _tag: "NoSession" });
    },
    TEST_TIMEOUT,
  );

  it(
    "REQ-273: a role the endpoint does not name is 403 RoleRefused; a named one passes",
    async () => {
      const employee = cookieOf(await signIn(server.base, { name: "ayse.demir", password: PASSWORD }));
      const finance = cookieOf(await signIn(server.base, { name: "zeynep.arslan", password: PASSWORD }));
      const refused = await fetch(`${server.base}/api/exports/finance-queue`, {
        headers: { cookie: `session=${employee.value}` },
      });
      expect(refused.status).toBe(403);
      expect(await refused.json()).toEqual({ _tag: "RoleRefused" });
      // The finance queue is built (story 39): a passing request is answered.
      const passed = await fetch(`${server.base}/api/exports/finance-queue`, {
        headers: { cookie: `session=${finance.value}` },
      });
      expect(passed.status).toBe(200);
    },
    TEST_TIMEOUT,
  );

  it(
    "REQ-478: on a live database the session export carries the bootstrap's anchor date and mode live",
    async () => {
      const own = await startServer(live.url);
      try {
        const response = await signIn(own.base, { name: "mert.kaya", password: PASSWORD });
        expect(response.status, own.child.transcript()).toBe(200);
        const body = (await response.json()) as Record<string, unknown>;
        expect(body).toMatchObject({ role: "operator", mode: "live", anchorDate: ANCHOR });
        expect(typeof body.workingDay).toBe("number");
        expect(body.workingDay as number).toBeGreaterThanOrEqual(1);
      } finally {
        await stopOwn(own);
      }
    },
    TEST_TIMEOUT,
  );

  it(
    "REQ-458: with PUBLIC_ORIGIN=https://… the cookie is __Host-session and Secure, and it authenticates",
    async () => {
      const own = await startServer(simulation.url, { PUBLIC_ORIGIN: "https://kernel.example.test" });
      try {
        const response = await signIn(own.base, { name: "zeynep.arslan", password: PASSWORD });
        expect(response.status, own.child.transcript()).toBe(200);
        const cookie = cookieOf(response);
        expect(cookie.name).toBe("__Host-session");
        expect(cookie.header).toContain("Secure");
        expect(cookie.header).toContain("HttpOnly");
        expect(cookie.header).toContain("Path=/");
        expect(cookie.header).not.toContain("Domain=");
        expect((await session(own.base, `__Host-session=${cookie.value}`)).status).toBe(200);
      } finally {
        await stopOwn(own);
      }
    },
    TEST_TIMEOUT,
  );

  it(
    "REQ-451: by default the server binds 127.0.0.1: a non-loopback IPv4 of this host is refused",
    async (ctx) => {
      const port = new URL(server.base).port;
      expect((await session(server.base)).status).toBe(401);
      const address = Object.values(networkInterfaces())
        .flat()
        .find((entry) => entry !== undefined && entry.family === "IPv4" && !entry.internal)?.address;
      if (address === undefined) {
        console.warn("REQ-451: this host has no non-loopback IPv4 address; the refusal is not checked here");
        ctx.skip();
        return;
      }
      const outcome = await fetch(`http://${address}:${port}/api/exports/session`, {
        signal: AbortSignal.timeout(5_000),
      }).then(
        (response) => `answered ${response.status}`,
        () => "refused",
      );
      expect(outcome).toBe("refused");
      // Control: bound to every address, the same probe is answered, so the refusal above is the bind address's.
      const open = await startServer(simulation.url, { HOST: "0.0.0.0" });
      try {
        const control = await fetch(`http://${address}:${new URL(open.base).port}/api/exports/session`, {
          signal: AbortSignal.timeout(5_000),
        }).then(
          (response) => `answered ${response.status}`,
          () => "refused",
        );
        expect(control, open.child.transcript()).toBe("answered 401");
      } finally {
        await stopOwn(open);
      }
    },
    TEST_TIMEOUT,
  );

  it(
    "REQ-457, REQ-419: the server answers on PORT and, with TELEMETRY_EXPORT=false, sends nothing to OTLP",
    async () => {
      otlp.hits = 0;
      const own = await startServer(simulation.url);
      try {
        const port = new URL(own.base).port;
        expect(own.base).toBe(`http://127.0.0.1:${port}`);
        expect((await signIn(own.base, { name: "ayse.demir", password: PASSWORD })).status).toBe(200);
        expect((await session(own.base)).status).toBe(401);
        await Bun.sleep(2_500);
        expect(otlp.hits, own.child.transcript()).toBe(0);
      } finally {
        await stopOwn(own);
      }
    },
    TEST_TIMEOUT,
  );

  it(
    "REQ-419 control: with TELEMETRY_EXPORT=true the server reaches the same endpoint",
    async () => {
      otlp.hits = 0;
      const own = await startServer(simulation.url, { TELEMETRY_EXPORT: "true" });
      try {
        await signIn(own.base, { name: "ayse.demir", password: PASSWORD });
        const deadline = Date.now() + 30_000;
        while (otlp.hits === 0 && Date.now() < deadline) await Bun.sleep(200);
        expect(otlp.hits, own.child.transcript()).toBeGreaterThan(0);
      } finally {
        await stopOwn(own);
      }
    },
    TEST_TIMEOUT,
  );

  it(
    "refuses to boot on a database that was never bootstrapped, logging the tag only",
    async () => {
      const port = freePort();
      const child = spawnBun("server.ts", serverEnv(unbootstrapped.url, port));
      const ended = await Promise.race([child.exited, Bun.sleep(TEST_TIMEOUT - 15_000).then(() => undefined)]);
      expect(ended, child.transcript()).toBeDefined();
      expect(ended?.code, child.transcript()).not.toBe(0);
      const output = [...child.stdout, ...child.stderr].join("\n");
      // The tag-only line exists first: "server failed" with `error.tag` SettingsUnavailable, so what follows is
      // checked against a log that holds the failure.
      expect(output, child.transcript()).toMatch(/server failed[\s\S]*"error\.tag": "SettingsUnavailable"/);
      expect(output).not.toContain(unbootstrapped.name);
      expect(output).not.toContain("postgres://");
      expect(output).not.toMatch(/^\s+at\s/m);
      // It never listened.
      const outcome = await fetch(`http://127.0.0.1:${port}/api/exports/session`).then(
        () => "answered",
        () => "refused",
      );
      expect(outcome).toBe("refused");
    },
    TEST_TIMEOUT,
  );

  it(
    "story 86: a server that answers and is sent SIGTERM shuts down and exits 0",
    async () => {
      const own = await startServer(simulation.url);
      process.kill(own.child.pid, "SIGTERM");
      const ended = await Promise.race([own.child.exited, Bun.sleep(45_000).then(() => undefined)]);
      expect(ended, own.child.transcript()).toEqual({ code: 0, signal: null });
    },
    TEST_TIMEOUT,
  );
});

describe("failed sign-ins are throttled (story 96)", () => {
  /**
   * The test reaches the server from loopback, the local proxy's address, so `X-Forwarded-For` names the client: each
   * test uses addresses of its own (RFC 5737), and the other tests' sign-ins, which send none, count on 127.0.0.1.
   */
  const from = (address: string, body: unknown) =>
    fetch(`${server.base}/api/auth/sign-in`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": address },
      body: JSON.stringify(body),
    });
  const WRONG = "not-the-password!";

  it(
    "REQ-577, REQ-579: five failures for a name from one address refuse the sixth there, even with the right password; another address signs in",
    async () => {
      // The window opens at the first failure, so the refusal's Retry-After is 900 less the seconds since then, at
      // most the seconds measured from sending the first failure to the refusal's answer (each failure hashes a
      // password, which is slow on a loaded machine). The test reads the wall clock, as the server does.
      const started = Date.now();
      for (let i = 0; i < 5; i++) {
        expect((await from("198.51.100.1", { name: "ayse.demir", password: WRONG })).status).toBe(401);
      }
      const refused = await from("198.51.100.1", { name: "ayse.demir", password: PASSWORD });
      const elapsed = Math.ceil((Date.now() - started) / 1000);
      expect(refused.status, server.child.transcript()).toBe(429);
      expect(Number(refused.headers.get("retry-after"))).toBeGreaterThanOrEqual(900 - elapsed);
      expect(Number(refused.headers.get("retry-after"))).toBeLessThanOrEqual(900);
      expect(refused.headers.getSetCookie()).toEqual([]);
      expect(await refused.json()).toEqual({ _tag: "SignInThrottled" });

      expect((await from("198.51.100.2", { name: "ayse.demir", password: PASSWORD })).status).toBe(200);
    },
    TEST_TIMEOUT,
  );

  it(
    "REQ-578: twenty failures from one address across names refuse that address",
    async () => {
      for (let i = 0; i < 20; i++) {
        const name = i % 2 === 0 ? `nobody.${i}` : USERS[i % USERS.length]?.name;
        expect((await from("198.51.100.3", { name, password: WRONG })).status).toBe(401);
      }
      const refused = await from("198.51.100.3", { name: "mert.kaya", password: PASSWORD });
      expect(refused.status).toBe(429);
      expect(refused.headers.get("retry-after")).not.toBeNull();
    },
    TEST_TIMEOUT,
  );

  it(
    "REQ-579: a throttled known name and a throttled unknown one get the same status, headers and body",
    async () => {
      // Each name's window opens at its first failure, so the two windows open as far apart as the known name's five
      // failures take (each hashes a password), and the two refusals are answered a moment apart. The two Retry-After
      // values may differ by at most the larger of those two spans, measured here and rounded up, which covers the
      // rounding; one more second is margin. Each value is also at most 900 and at least 900 less the seconds since the
      // first failure. The in-memory test with TestClock checks the answers byte for byte. The test reads the wall
      // clock, as the server does.
      const started = Date.now();
      let secondOpened = started;
      for (const name of ["zeynep.arslan", "nobody.at.all"]) {
        for (let i = 0; i < 5; i++) {
          expect((await from("198.51.100.4", { name, password: WRONG })).status).toBe(401);
          if (name === "nobody.at.all" && i === 0) secondOpened = Date.now();
        }
      }
      const refusing = Date.now();
      const known = await from("198.51.100.4", { name: "zeynep.arslan", password: PASSWORD });
      const unknown = await from("198.51.100.4", { name: "nobody.at.all", password: PASSWORD });
      const refused = Date.now();
      const apart = Math.ceil(Math.max(secondOpened - started, refused - refusing) / 1000);
      const shape = async (response: Response) => ({
        status: response.status,
        body: await response.text(),
        headers: [...response.headers.keys()].filter((key) => key !== "date").sort(),
        retryAfter: Number(response.headers.get("retry-after")),
      });
      const [a, b] = [await shape(known), await shape(unknown)];
      expect(a.status).toBe(429);
      expect({ ...b, retryAfter: 0 }).toEqual({ ...a, retryAfter: 0 });
      expect(Math.abs(a.retryAfter - b.retryAfter)).toBeLessThanOrEqual(apart + 1);
      const total = Math.ceil((refused - started) / 1000);
      for (const retryAfter of [a.retryAfter, b.retryAfter]) {
        expect(retryAfter).toBeGreaterThanOrEqual(900 - total);
        expect(retryAfter).toBeLessThanOrEqual(900);
      }
    },
    TEST_TIMEOUT,
  );

  // Story 98 (REQ-583): each test below has a /64 and IPv4 addresses (RFC 3849, RFC 5737) that no other test uses.
  it(
    "REQ-583: failures from two addresses in one /64 share a count; another /64 has its own",
    async () => {
      for (let i = 0; i < 5; i++) {
        const address = i % 2 === 0 ? "2001:db8:98:1::1" : "2001:db8:98:1:8000::1";
        expect((await from(address, { name: "nobody.v6", password: WRONG })).status).toBe(401);
      }
      const refused = await from("2001:db8:98:1:ffff::2", { name: "nobody.v6", password: WRONG });
      expect(refused.status, server.child.transcript()).toBe(429);
      expect(await refused.json()).toEqual({ _tag: "SignInThrottled" });
      // Another /64 starts from nothing: its own five failures are answered, the sixth is refused.
      for (let i = 0; i < 5; i++) {
        expect((await from(`2001:db8:98:2::${i + 1}`, { name: "nobody.v6", password: WRONG })).status).toBe(401);
      }
      expect((await from("2001:db8:98:2::9", { name: "nobody.v6", password: WRONG })).status).toBe(429);
    },
    TEST_TIMEOUT,
  );

  it(
    "REQ-583: an IPv4 client is counted by its address, and an IPv4-mapped one as that address",
    async () => {
      for (let i = 0; i < 5; i++) {
        const address = i % 2 === 0 ? "::ffff:192.0.2.98" : "192.0.2.98";
        expect((await from(address, { name: "nobody.v4", password: WRONG })).status).toBe(401);
      }
      expect((await from("192.0.2.98", { name: "nobody.v4", password: WRONG })).status).toBe(429);
      expect((await from("192.0.2.99", { name: "nobody.v4", password: WRONG })).status).toBe(401);
    },
    TEST_TIMEOUT,
  );
});

describe("invite links (story 105)", () => {
  /**
   * A server of its own with invites on, at an https origin (so the cookie is `__Host-session`). Every request names a
   * client address of its own through the local proxy's `X-Forwarded-For` (RFC 5737), because every refusal charges the
   * address rule of one server process. Tokens are issued in the test with the server's secret, as the CLI does.
   */
  const ORIGIN = "https://kernel.example.test";
  const nowSeconds = () => Math.floor(Date.now() / 1000);
  const tokenFor = (user: string, overrides: Partial<Parameters<typeof issueInvite>[0]> = {}) => {
    const issuedAt = nowSeconds();
    const issued = issueInvite({
      secret: SECRET,
      origin: ORIGIN,
      user,
      label: "Interviewer A",
      issuedAt,
      expiresAt: issuedAt + 3 * 24 * 60 * 60,
      ...overrides,
    });
    if (Option.isNone(issued)) throw new Error("not issued");
    return issued.value;
  };
  const invite = (base: string, address: string, body: unknown) =>
    fetch(`${base}/api/auth/invite`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": address },
      body: JSON.stringify(body),
    });
  const shape = async (response: Response) => ({
    status: response.status,
    body: await response.text(),
    headers: [...response.headers.entries()].filter(([key]) => key !== "date").sort(),
  });

  let own: Running;
  beforeAll(async () => {
    own = await startServer(simulation.url, { INVITES_ENABLED: "true", PUBLIC_ORIGIN: ORIGIN });
  }, TEST_TIMEOUT);
  afterAll(async () => {
    if (own !== undefined) await stopOwn(own);
  }, TEST_TIMEOUT);

  it(
    "REQ-621, REQ-626: a good token signs the user in for 12 hours; the use is logged once with user and label, never the token",
    async () => {
      const token = tokenFor("ayse.demir");
      const before = Date.now();
      const response = await invite(own.base, "198.51.100.105", { token });
      expect(response.status, own.child.transcript()).toBe(200);
      const body = (await response.json()) as Record<string, unknown>;
      expect(body).toMatchObject({ _tag: "session", name: "ayse.demir", role: "employee" });
      const cookie = cookieOf(response);
      expect(cookie.name).toBe("__Host-session");
      const expires = Date.parse(/Expires=([^;]+)/i.exec(cookie.header)?.[1] ?? "");
      expect(Math.abs(expires - (before + 12 * 60 * 60 * 1000))).toBeLessThan(10_000);
      expect((await session(own.base, `__Host-session=${cookie.value}`)).status).toBe(200);

      // A refused one, then the log: one line for the use, the user and the label in it, no token anywhere.
      expect((await invite(own.base, "198.51.100.106", { token: `${token}x` })).status).toBe(401);
      await Bun.sleep(500);
      const output = [...own.child.stdout, ...own.child.stderr];
      // The logger prints each record over several lines: the body, then its attributes.
      const at = output.findIndex((line) => line.includes('body: "invite sign-in"'));
      expect(
        output.filter((line) => line.includes("invite sign-in")),
        own.child.transcript(),
      ).toHaveLength(1);
      const record = output.slice(at, at + 6).join("\n");
      expect(record).toContain('user: "ayse.demir"');
      expect(record).toContain('label: "Interviewer A"');
      expect(record).toContain("expiresAt:");
      const [payload, mac] = token.split(".") as [string, string];
      for (const piece of [token, payload, mac]) expect(output.join("\n")).not.toContain(piece);
    },
    TEST_TIMEOUT,
  );

  it(
    "REQ-623: a tampered, expired, foreign or unknown-user token is answered as a failed sign-in, with no cookie",
    async () => {
      const failed = await shape(await signIn(own.base, { name: "ayse.demir", password: "not-the-password!" }));
      expect(failed.status).toBe(401);
      const good = tokenFor("ayse.demir");
      const issuedAt = nowSeconds() - 10 * 24 * 60 * 60;
      const bad = [
        `${good.slice(0, 10)}${good[10] === "A" ? "B" : "A"}${good.slice(11)}`,
        tokenFor("ayse.demir", { issuedAt, expiresAt: issuedAt + 24 * 60 * 60 }),
        tokenFor("ayse.demir", { origin: "https://live.kernel.example.test" }),
        tokenFor("nobody.here"),
      ];
      for (const [i, token] of bad.entries()) {
        expect(await shape(await invite(own.base, `198.51.100.${110 + i}`, { token }))).toEqual(failed);
      }
    },
    TEST_TIMEOUT,
  );

  it(
    "REQ-624: twenty refused tokens from one address; the 21st, even a good one, is 429 with Retry-After",
    async () => {
      for (let i = 0; i < 20; i++)
        expect((await invite(own.base, "198.51.100.120", { token: `bad.${i}` })).status).toBe(401);
      const refused = await invite(own.base, "198.51.100.120", { token: tokenFor("ayse.demir") });
      expect(refused.status).toBe(429);
      expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
      expect(refused.headers.getSetCookie()).toEqual([]);
      expect(await refused.json()).toEqual({ _tag: "SignInThrottled" });
    },
    TEST_TIMEOUT,
  );

  it(
    "REQ-616: with invites off (the shared server) a good token is refused as a failed sign-in",
    async () => {
      const response = await fetch(`${server.base}/api/auth/invite`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.130" },
        body: JSON.stringify({ token: tokenFor("ayse.demir") }),
      });
      expect(response.status).toBe(401);
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(await response.json()).toEqual({ _tag: "SignInRefused" });
    },
    TEST_TIMEOUT,
  );

  it(
    "REQ-625: a not-before time after the token's issue, and a restart, revoke it; a token issued after still works",
    async () => {
      const earlier = tokenFor("ayse.demir", { issuedAt: nowSeconds() - 60, expiresAt: nowSeconds() + 3600 });
      const notBefore = new Date((nowSeconds() - 30) * 1000).toISOString();
      const restarted = await startServer(simulation.url, {
        INVITES_ENABLED: "true",
        PUBLIC_ORIGIN: ORIGIN,
        INVITES_NOT_BEFORE: notBefore,
      });
      try {
        expect((await invite(restarted.base, "198.51.100.140", { token: earlier })).status).toBe(401);
        expect((await invite(restarted.base, "198.51.100.141", { token: tokenFor("mert.kaya") })).status).toBe(200);
      } finally {
        await stopOwn(restarted);
      }
    },
    TEST_TIMEOUT,
  );

  it(
    "REQ-626: a payload that fails its Schema is 400; neither the answer nor any log line holds its text",
    async () => {
      const planted = tokenFor("ayse.demir", { label: "planted-label-626" });
      const answers = [
        await invite(own.base, "198.51.100.150", { token: 5 }),
        await invite(own.base, "198.51.100.150", { token: [planted] }),
        await invite(own.base, "198.51.100.150", { token: { planted } }),
      ];
      const bodies = await Promise.all(answers.map((a) => a.text()));
      expect(answers.map((a) => a.status)).toEqual([400, 400, 400]);
      await Bun.sleep(500);
      const everything = [...bodies, ...own.child.stdout, ...own.child.stderr].join("\n");
      const [payload, mac] = planted.split(".") as [string, string];
      for (const piece of [planted, payload, mac]) expect(everything, own.child.transcript()).not.toContain(piece);
    },
    TEST_TIMEOUT,
  );

  it(
    "AD-25 rule 6: sign-in and invite take JSON only: another type is 415, none is 401; no CORS header, preflight included",
    async () => {
      for (const path of ["/api/auth/sign-in", "/api/auth/invite"]) {
        const json =
          path === "/api/auth/invite"
            ? JSON.stringify({ token: tokenFor("ayse.demir") })
            : JSON.stringify({ name: "ayse.demir", password: PASSWORD });
        const form = new FormData();
        form.set("token", "x");
        const cases: ReadonlyArray<readonly [string, RequestInit]> = [
          ["text/plain", { body: json, headers: { "content-type": "text/plain;charset=UTF-8" } }],
          ["urlencoded", { body: new URLSearchParams({ token: "x", name: "ayse.demir", password: PASSWORD }) }],
          ["multipart", { body: form }],
        ];
        for (const [label, init] of cases) {
          const response = await fetch(`${own.base}${path}`, {
            method: "POST",
            ...init,
            headers: { ...(init.headers as Record<string, string> | undefined), "x-forwarded-for": "198.51.100.160" },
          });
          expect(response.status, `${path} ${label}`).toBe(415);
          expect(response.headers.getSetCookie()).toEqual([]);
        }
        // No content type: a raw HTTP request, since fetch adds one to every body.
        const raw = await rawPost(own.base, path, json);
        expect(raw.status, `${path} none: ${raw.text}`).toBe(401);
        expect(raw.text).toContain('{"_tag":"SignInRefused"}');
        expect(raw.text.toLowerCase()).not.toContain("set-cookie");

        for (const response of [
          await fetch(`${own.base}${path}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              origin: "https://elsewhere.example",
              "x-forwarded-for": "198.51.100.161",
            },
            body: json,
          }),
          await fetch(`${own.base}${path}`, {
            method: "OPTIONS",
            headers: {
              origin: "https://elsewhere.example",
              "access-control-request-method": "POST",
              "access-control-request-headers": "content-type",
            },
          }),
        ]) {
          expect([...response.headers.keys()].filter((key) => key.startsWith("access-control-"))).toEqual([]);
        }
      }
    },
    TEST_TIMEOUT,
  );
});

/** A POST with a body and no content-type header, written on a socket. The status and the whole answer. */
const rawPost = async (base: string, path: string, body: string) => {
  const url = new URL(base);
  const chunks: Array<string> = [];
  const done = Promise.withResolvers<void>();
  const socket = await Bun.connect({
    hostname: url.hostname,
    port: Number(url.port),
    socket: {
      data: (_socket, data) => void chunks.push(new TextDecoder().decode(data)),
      close: () => done.resolve(),
      error: () => done.resolve(),
    },
  });
  const bytes = new TextEncoder().encode(body).length;
  socket.write(
    `POST ${path} HTTP/1.1\r\nHost: ${url.host}\r\nX-Forwarded-For: 198.51.100.170\r\nContent-Length: ${bytes}\r\nConnection: close\r\n\r\n${body}`,
  );
  await Promise.race([done.promise, Bun.sleep(10_000)]);
  socket.end();
  const text = chunks.join("");
  return { status: Number(/^HTTP\/1\.1 (\d{3})/.exec(text)?.[1]), text };
};
