/**
 * `just cli invite` (story 105, REQ-617, REQ-618) against a fresh database with two seeded users: the link, the role
 * and the expiry printed once; the token's six fields; the operator's note; every refusal as a tag on stderr and exit
 * code 1. The session secret is random per run.
 */
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "@effect/vitest";
import { verifyInvite } from "@kernel/auth/invite/inviteToken";
import { SeedLive } from "@kernel/auth/SeedLive";
import { UserSeeder } from "@kernel/auth/service/UserSeeder";
import { PasswordHashConfig } from "@kernel/config/PasswordHashConfig";
import type { Db } from "@kernel/db/Db";
import { dbLayerFor, type FreshDatabase, freshDatabase } from "@kernel/test-utils/freshDatabase";
import { ConfigProvider, Effect, Layer, Option } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import { OPERATOR_NOTE, parseInviteArguments, reported, runInvite } from "../src/commands/invite.js";

const TIMEOUT = 120_000;
const SECRET = randomBytes(32).toString("base64url");
const ORIGIN = "https://kernel.example.test";
const DAY = 24 * 60 * 60;

let database: FreshDatabase;

beforeAll(async () => {
  database = await freshDatabase("cli_invite");
  const db: Layer.Layer<Db, SqlError> = dbLayerFor(database.url, 1);
  const hashConfig = Layer.succeed(PasswordHashConfig, {
    argon2MemoryCost: 8192,
    argon2TimeCost: 1,
    argon2Parallelism: 1,
    hashConcurrency: 1,
  });
  await Effect.runPromise(
    Effect.gen(function* () {
      const seeder = yield* UserSeeder;
      const password = randomBytes(16).toString("hex");
      yield* seeder.seedUser({ name: "ayse.demir", role: "employee", password });
      yield* seeder.seedUser({ name: "mert.kaya", role: "operator", password });
    }).pipe(Effect.provide(SeedLive.pipe(Layer.provide(hashConfig), Layer.provideMerge(db)))),
  );
}, TIMEOUT);

afterAll(async () => {
  await database?.drop();
}, TIMEOUT);

const envOf = (extra: Readonly<Record<string, string>> = {}) => ({
  DATABASE_URL: database.url,
  AUTH_SECRET: SECRET,
  PUBLIC_ORIGIN: ORIGIN,
  DB_POOL_SIZE: "1",
  ...extra,
});

/** Runs `effect` with `env` as the whole environment, capturing stdout and stderr lines. */
const captured = <A, E>(effect: Effect.Effect<A, E>, env: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const out: Array<string> = [];
    const err: Array<string> = [];
    const log = vi.spyOn(console, "log").mockImplementation((...args: Array<unknown>) => {
      out.push(args.map(String).join(" "));
    });
    const error = vi.spyOn(console, "error").mockImplementation((...args: Array<unknown>) => {
      err.push(args.map(String).join(" "));
    });
    const before = process.exitCode;
    try {
      yield* Effect.exit(effect.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })))));
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
    const exitCode = process.exitCode;
    process.exitCode = before;
    return { out, err, exitCode };
  });

describe("invite, the command (REQ-617)", () => {
  it.live(
    "an employee: the link, the role and the expiry, once; the token decodes to its six fields and verifies",
    () =>
      Effect.gen(function* () {
        const started = Date.now();
        const run = yield* captured(
          runInvite(["--user", "AYSE.DEMIR", "--label", "Interviewer A", "--days", "3"]),
          envOf(),
        );
        expect(run.err).toEqual([]);
        expect(run.out).toHaveLength(3);
        const [link, user, expires] = run.out as [string, string, string];
        expect(link.startsWith(`${ORIGIN}/invite#`)).toBe(true);
        expect(user).toBe("user: ayse.demir (employee)");

        const token = link.slice(`${ORIGIN}/invite#`.length);
        const [payload] = token.split(".");
        const fields = JSON.parse(Buffer.from(payload ?? "", "base64url").toString("utf8")) as { iat: number };
        // The issue time is the command's clock, now.
        expect(Math.abs(fields.iat * 1000 - started)).toBeLessThan(5_000);
        // REQ-618: all six fields, the stored name (not as typed).
        expect(fields).toEqual({
          p: "invite-v1",
          o: ORIGIN,
          u: "ayse.demir",
          l: "Interviewer A",
          iat: fields.iat,
          exp: fields.iat + 3 * DAY,
        });
        expect(expires).toBe(`expires: ${new Date((fields.iat + 3 * DAY) * 1000).toISOString()}`);
        const verified = verifyInvite(token, {
          secret: SECRET,
          origin: ORIGIN,
          now: new Date(),
          notBefore: Option.none(),
        });
        expect(Option.getOrUndefined(verified)?.user).toBe("ayse.demir");
      }),
    TIMEOUT,
  );

  it.live(
    "an operator: the same three lines and the one-operator note",
    () =>
      Effect.gen(function* () {
        const run = yield* captured(runInvite(["--user=mert.kaya", "--label=Panel B"]), envOf());
        expect(run.out).toHaveLength(4);
        expect(run.out[1]).toBe("user: mert.kaya (operator)");
        // The default life is 7 days.
        const expiry = Date.parse(run.out[2]?.replace("expires: ", "") ?? "");
        expect(Math.abs(expiry - (Date.now() + 7 * DAY * 1000))).toBeLessThan(5_000);
        expect(run.out[3]).toBe(OPERATOR_NOTE);
      }),
    TIMEOUT,
  );

  it.live(
    "an unknown user, no label, no user, a bad label or no PUBLIC_ORIGIN: the error tag only, exit code 1, no link",
    () =>
      Effect.gen(function* () {
        const cases: ReadonlyArray<readonly [ReadonlyArray<string>, Record<string, string>, string]> = [
          [["--user", "nobody.here", "--label", "x"], envOf(), "InviteUserUnknown"],
          [["--user", "ayse.demir"], envOf(), "InviteArgumentsRefused"],
          [["--label", "x"], envOf(), "InviteArgumentsRefused"],
          [["--user", "ayse.demir", "--label", "a\nb"], envOf(), "InviteArgumentsRefused"],
          [["--user", "ayse.demir", "--label", "x".repeat(81)], envOf(), "InviteArgumentsRefused"],
          [["--user", "ayse.demir", "--label", "x", "--role", "operator"], envOf(), "InviteArgumentsRefused"],
          [
            ["--user", "ayse.demir", "--label", "x"],
            { DATABASE_URL: database.url, AUTH_SECRET: SECRET },
            "InviteOriginMissing",
          ],
        ];
        for (const [argv, env, tag] of cases) {
          const direct = yield* captured(reported(runInvite(argv)), env);
          expect(direct.out, argv.join(" ")).toEqual([]);
          expect(direct.err, argv.join(" ")).toEqual([`invite refused: ${tag}`]);
          expect(direct.exitCode).toBe(1);
        }
      }),
    TIMEOUT,
  );
});

describe("--days (REQ-618)", () => {
  it("takes an integer from 1 to 14; refuses 0, 15, a fraction and words", () => {
    const base = ["--user", "u", "--label", "l"];
    expect(parseInviteArguments([...base, "--days", "1"])?.days).toBe(1);
    expect(parseInviteArguments([...base, "--days", "14"])?.days).toBe(14);
    expect(parseInviteArguments(base)?.days).toBe(7);
    // A flag in a value's place is refused, not taken as the value.
    expect(parseInviteArguments(["--user", "ayse.demir", "--label", "--days"])).toBeUndefined();
    expect(parseInviteArguments(["--user", "--label", "x"])).toBeUndefined();
    for (const days of ["0", "15", "1.5", "-1", "seven", "1e1"]) {
      expect(parseInviteArguments([...base, "--days", days]), days).toBeUndefined();
    }
  });
});
