import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "@effect/vitest";
import { Cause, ConfigProvider, Effect, Exit, Layer, Option, Redacted } from "effect";
import { AuthConfig } from "../src/AuthConfig.js";
import { BedrockConfig } from "../src/BedrockConfig.js";
import { ClusterConfig } from "../src/ClusterConfig.js";
import { DbConfig } from "../src/DbConfig.js";
import { LocalServicesConfig } from "../src/LocalServicesConfig.js";
import { LogConfig } from "../src/LogConfig.js";
import { OpenCodeGoConfig } from "../src/OpenCodeGoConfig.js";
import { OtelConfig } from "../src/OtelConfig.js";
import { SeedConfig } from "../src/SeedConfig.js";
import { ServerConfig } from "../src/ServerConfig.js";
import { TypeSafeConfig } from "../src/TypeSafeConfig.js";
import { build, checkFailedKeys, SECRET } from "./helpers.js";

const all = Layer.mergeAll(
  AuthConfig.layer,
  BedrockConfig.layer,
  ClusterConfig.layer,
  DbConfig.layer,
  LocalServicesConfig.layer,
  LogConfig.layer,
  OpenCodeGoConfig.layer,
  OtelConfig.layer,
  SeedConfig.layer,
  ServerConfig.layer,
  TypeSafeConfig.layer,
);

describe("every config layer from AUTH_SECRET alone", () => {
  it.effect("builds with its defaults, and the provider keys are None", () =>
    Effect.gen(function* () {
      const read = Effect.gen(function* () {
        return {
          auth: yield* AuthConfig,
          bedrock: yield* BedrockConfig,
          cluster: yield* ClusterConfig,
          db: yield* DbConfig,
          local: yield* LocalServicesConfig,
          log: yield* LogConfig,
          openCodeGo: yield* OpenCodeGoConfig,
          otel: yield* OtelConfig,
          seed: yield* SeedConfig,
          server: yield* ServerConfig,
          typeSafe: yield* TypeSafeConfig,
        };
      });
      const c = yield* Effect.provide(
        read,
        all.pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { AUTH_SECRET: SECRET } })))),
      );

      expect(c.local).toEqual({ pgPort: 25432, otlpHttpPort: 24318 });
      expect(Redacted.value(c.db.url)).toBe("postgres://kernel:kernel@localhost:25432/kernel");
      expect(c.db.poolSize).toBe(10);
      expect(c.db.statementTimeoutMillis).toBe(10_000);
      expect(c.otel.endpoint).toBe("http://localhost:24318");
      expect(c.otel.serviceName).toBe("agent-kernel");
      expect(c.cluster).toEqual({
        pollIntervalMillis: 1000,
        retentionDays: 7,
        poolSize: 20,
        runnerHost: "127.0.0.1",
        runnerPort: 34431,
      });
      expect(c.auth.sessionIdleSeconds).toBe(604800);
      expect(c.auth.cookieSecure).toBe(false);
      expect(c.server).toEqual({
        port: 3000,
        host: "127.0.0.1",
        publicOrigin: Option.none(),
        corsOrigins: ["http://localhost:5173"],
        corsMaxAge: 86400,
      });
      expect(c.otel.exportEnabled).toBe(true);
      expect(c.bedrock.region).toBe("us-east-1");
      expect(c.bedrock.credentialsMode).toBe("iam-role");
      expect(Option.isNone(c.bedrock.accessKeyId)).toBe(true);
      expect(Option.isNone(c.bedrock.secretAccessKey)).toBe(true);
      expect(Option.isNone(c.bedrock.sessionToken)).toBe(true);
      expect(Option.isNone(c.bedrock.apiKey)).toBe(true);
      expect(c.openCodeGo.baseUrl).toBe("https://opencode.ai/zen/go/v1");
      expect(Option.isNone(c.openCodeGo.apiKey)).toBe(true);
      expect(Option.isNone(c.typeSafe.baseUrl)).toBe(true);
      expect(Option.isNone(c.typeSafe.apiKey)).toBe(true);
      expect(c.seed.allowDefaultPassword).toBe(false);
      expect(c.seed.passwords._tag === "Shared" && Redacted.value(c.seed.passwords.password)).toBe(
        "kernel-seed-password",
      );
      expect(c.log.level).toBe("info");
    }),
  );
});

describe("blank values, as .env.example leaves them", () => {
  it.effect("an empty value counts as unset: defaults apply and optional keys are None", () =>
    Effect.gen(function* () {
      const blank = {
        AUTH_SECRET: SECRET,
        DATABASE_URL: "",
        OTEL_ENDPOINT: "",
        AWS_ACCESS_KEY_ID: "",
        AWS_SECRET_ACCESS_KEY: "",
        AWS_SESSION_TOKEN: "",
        AWS_BEARER_TOKEN_BEDROCK: "",
        OPENCODE_GO_API_KEY: "",
        TYPESAFE_BASE_URL: "",
        TYPESAFE_API_KEY: "",
        PUBLIC_ORIGIN: "",
      };
      const db = yield* build(DbConfig, DbConfig.layer, blank);
      expect(Redacted.value(db.url)).toBe("postgres://kernel:kernel@localhost:25432/kernel");
      const otel = yield* build(OtelConfig, OtelConfig.layer, blank);
      expect(otel.endpoint).toBe("http://localhost:24318");
      const bedrock = yield* build(BedrockConfig, BedrockConfig.layer, blank);
      expect(Option.isNone(bedrock.accessKeyId) && Option.isNone(bedrock.sessionToken)).toBe(true);
      expect(Option.isNone(bedrock.apiKey)).toBe(true);
      const go = yield* build(OpenCodeGoConfig, OpenCodeGoConfig.layer, blank);
      expect(Option.isNone(go.apiKey)).toBe(true);
      const ts = yield* build(TypeSafeConfig, TypeSafeConfig.layer, blank);
      expect(Option.isNone(ts.baseUrl) && Option.isNone(ts.apiKey)).toBe(true);
      const server = yield* build(ServerConfig, ServerConfig.layer, blank);
      expect(Option.isNone(server.publicOrigin)).toBe(true);
      const auth = yield* build(AuthConfig, AuthConfig.layer, blank);
      expect(auth.cookieSecure).toBe(false);
    }),
  );
});

describe("LocalServicesConfig ports drive the default URLs", () => {
  it.effect("DATABASE_URL defaults to the compose port", () =>
    Effect.gen(function* () {
      const db = yield* build(DbConfig, DbConfig.layer, { KERNEL_PG_PORT: "15432" });
      expect(Redacted.value(db.url)).toBe("postgres://kernel:kernel@localhost:15432/kernel");
    }),
  );

  it.effect("OTEL_ENDPOINT defaults to the compose OTLP port", () =>
    Effect.gen(function* () {
      const otel = yield* build(OtelConfig, OtelConfig.layer, { KERNEL_OTLP_HTTP_PORT: "14318" });
      expect(otel.endpoint).toBe("http://localhost:14318");
    }),
  );

  it.effect("a set DATABASE_URL and OTEL_ENDPOINT win over the defaults", () =>
    Effect.gen(function* () {
      const db = yield* build(DbConfig, DbConfig.layer, {
        DATABASE_URL: "postgres://a:b@db:5432/kernel_sim",
        KERNEL_PG_PORT: "15432",
      });
      expect(Redacted.value(db.url)).toBe("postgres://a:b@db:5432/kernel_sim");
      const otel = yield* build(OtelConfig, OtelConfig.layer, { OTEL_ENDPOINT: "http://collector:4318" });
      expect(otel.endpoint).toBe("http://collector:4318");
    }),
  );

  it.effect("an invalid port fails", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(build(DbConfig, DbConfig.layer, { KERNEL_PG_PORT: "not-a-port" }));
      expect(Exit.isFailure(exit)).toBe(true);
    }),
  );
});

describe("overrides and invalid values", () => {
  it.effect("DbConfig reads its overrides and refuses a zero statement timeout", () =>
    Effect.gen(function* () {
      const db = yield* build(DbConfig, DbConfig.layer, {
        DB_POOL_SIZE: "20",
        DB_STATEMENT_TIMEOUT_MS: "500",
      });
      expect(db.poolSize).toBe(20);
      expect(db.statementTimeoutMillis).toBe(500);
      const exit = yield* Effect.exit(build(DbConfig, DbConfig.layer, { DB_STATEMENT_TIMEOUT_MS: "0" }));
      expect(Exit.isFailure(exit)).toBe(true);
    }),
  );

  it.effect("OtelConfig refuses an export interval under one second", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(build(OtelConfig, OtelConfig.layer, { OTEL_METRIC_EXPORT_INTERVAL_MS: "10" }));
      expect(Exit.isFailure(exit)).toBe(true);
    }),
  );

  it.effect("ClusterConfig reads its overrides and refuses a non-positive poll interval", () =>
    Effect.gen(function* () {
      const cluster = yield* build(ClusterConfig, ClusterConfig.layer, {
        CLUSTER_POLL_INTERVAL_MS: "250",
        CLUSTER_RUNNER_PORT: "40000",
      });
      expect(cluster.pollIntervalMillis).toBe(250);
      expect(cluster.runnerPort).toBe(40000);
      const exit = yield* Effect.exit(build(ClusterConfig, ClusterConfig.layer, { CLUSTER_POLL_INTERVAL_MS: "0" }));
      expect(Exit.isFailure(exit)).toBe(true);
    }),
  );

  it.effect("ServerConfig splits the CORS origins", () =>
    Effect.gen(function* () {
      const server = yield* build(ServerConfig, ServerConfig.layer, {
        PORT: "4000",
        SERVER_CORS_ORIGINS: "http://a.test, http://b.test",
      });
      expect(server.port).toBe(4000);
      expect(server.corsOrigins).toEqual(["http://a.test", "http://b.test"]);
    }),
  );

  it.effect("LogConfig refuses an unknown level", () =>
    Effect.gen(function* () {
      const log = yield* build(LogConfig, LogConfig.layer, { LOG_LEVEL: "debug" });
      expect(log.level).toBe("debug");
      const exit = yield* Effect.exit(build(LogConfig, LogConfig.layer, { LOG_LEVEL: "loud" }));
      expect(Exit.isFailure(exit)).toBe(true);
    }),
  );

  it.effect("OpenCodeGoConfig and TypeSafeConfig read their keys as Redacted", () =>
    Effect.gen(function* () {
      const go = yield* build(OpenCodeGoConfig, OpenCodeGoConfig.layer, {
        OPENCODE_GO_BASE_URL: "https://go.test/v1",
        OPENCODE_GO_API_KEY: "go-key",
      });
      expect(go.baseUrl).toBe("https://go.test/v1");
      expect(Option.map(go.apiKey, Redacted.value)).toEqual(Option.some("go-key"));
      expect(String(Option.getOrThrow(go.apiKey))).not.toContain("go-key");

      const ts = yield* build(TypeSafeConfig, TypeSafeConfig.layer, {
        TYPESAFE_BASE_URL: "https://ts.test/v1",
        TYPESAFE_API_KEY: "ts-key",
      });
      expect(ts.baseUrl).toEqual(Option.some("https://ts.test/v1"));
      expect(Option.map(ts.apiKey, Redacted.value)).toEqual(Option.some("ts-key"));
      expect(String(Option.getOrThrow(ts.apiKey))).not.toContain("ts-key");
    }),
  );

  it.effect("SeedConfig reads an override as Redacted", () =>
    Effect.gen(function* () {
      const seed = yield* build(SeedConfig, SeedConfig.layer, { SEED_USER_PASSWORD: "other-password" });
      expect(seed.passwords._tag).toBe("Shared");
      if (seed.passwords._tag === "Shared") {
        expect(Redacted.value(seed.passwords.password)).toBe("other-password");
        expect(String(seed.passwords.password)).not.toContain("other-password");
      }
    }),
  );
});

describe("AuthConfig", () => {
  it.effect("dies with ConfigCheckFailed naming AUTH_SECRET when it is missing or empty", () =>
    Effect.gen(function* () {
      expect(checkFailedKeys(yield* Effect.exit(build(AuthConfig, AuthConfig.layer, {})))).toEqual(["AUTH_SECRET"]);
      expect(checkFailedKeys(yield* Effect.exit(build(AuthConfig, AuthConfig.layer, { AUTH_SECRET: "" })))).toEqual([
        "AUTH_SECRET",
      ]);
    }),
  );

  it.effect("dies with ConfigCheckFailed naming AUTH_SECRET when it is under 32 characters", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(build(AuthConfig, AuthConfig.layer, { AUTH_SECRET: "short" }));
      expect(checkFailedKeys(exit)).toEqual(["AUTH_SECRET"]);
    }),
  );

  it.effect("keeps the secret Redacted", () =>
    Effect.gen(function* () {
      const auth = yield* build(AuthConfig, AuthConfig.layer, { AUTH_SECRET: SECRET });
      expect(Redacted.value(auth.secret)).toBe(SECRET);
      expect(String(auth.secret)).not.toContain(SECRET);
      expect(JSON.stringify(auth)).not.toContain(SECRET);
    }),
  );

  it.effect("requires AUTH_COOKIE_SECURE when NODE_ENV=production", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        build(AuthConfig, AuthConfig.layer, { AUTH_SECRET: SECRET, NODE_ENV: "production" }),
      );
      expect(checkFailedKeys(exit)).toEqual(["NODE_ENV", "AUTH_COOKIE_SECURE"]);
      const auth = yield* build(AuthConfig, AuthConfig.layer, {
        AUTH_SECRET: SECRET,
        NODE_ENV: "production",
        AUTH_COOKIE_SECURE: "true",
      });
      expect(auth.cookieSecure).toBe(true);
    }),
  );

  it.effect("refuses a non-positive session length", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        build(AuthConfig, AuthConfig.layer, { AUTH_SECRET: SECRET, AUTH_SESSION_IDLE_SECONDS: "0" }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
    }),
  );
});

describe("BedrockConfig", () => {
  it.effect("reads explicit credentials as Redacted", () =>
    Effect.gen(function* () {
      const bedrock = yield* build(BedrockConfig, BedrockConfig.layer, {
        AWS_REGION: "eu-central-1",
        BEDROCK_CREDENTIALS_MODE: "explicit",
        AWS_ACCESS_KEY_ID: "AKIAEXAMPLE",
        AWS_SECRET_ACCESS_KEY: "secret-key",
        AWS_SESSION_TOKEN: "session-token",
      });
      expect(bedrock.region).toBe("eu-central-1");
      expect(Option.map(bedrock.accessKeyId, Redacted.value)).toEqual(Option.some("AKIAEXAMPLE"));
      expect(Option.map(bedrock.sessionToken, Redacted.value)).toEqual(Option.some("session-token"));
      expect(String(Option.getOrThrow(bedrock.secretAccessKey))).not.toContain("secret-key");
      // No model id, temperature or token limit: those are settings.
      expect(Object.keys(bedrock).sort()).toEqual([
        "accessKeyId",
        "apiKey",
        "credentialsMode",
        "region",
        "secretAccessKey",
        "sessionToken",
      ]);
    }),
  );

  it.effect("dies with ConfigCheckFailed when explicit mode lacks a key", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        build(BedrockConfig, BedrockConfig.layer, {
          BEDROCK_CREDENTIALS_MODE: "explicit",
          AWS_ACCESS_KEY_ID: "AKIAEXAMPLE",
        }),
      );
      expect(checkFailedKeys(exit)).toEqual(["BEDROCK_CREDENTIALS_MODE", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"]);
    }),
  );

  it.effect("iam-role mode reads with no key at all, and ignores a Bedrock API key beside it", () =>
    Effect.gen(function* () {
      const bedrock = yield* build(BedrockConfig, BedrockConfig.layer, { BEDROCK_CREDENTIALS_MODE: "iam-role" });
      expect(bedrock.credentialsMode).toBe("iam-role");
      const withKey = yield* build(BedrockConfig, BedrockConfig.layer, {
        BEDROCK_CREDENTIALS_MODE: "iam-role",
        AWS_BEARER_TOKEN_BEDROCK: "stub-bedrock-api-key",
      });
      expect(withKey.credentialsMode).toBe("iam-role");
    }),
  );

  it.effect("explicit mode still reads with a Bedrock API key beside the pair", () =>
    Effect.gen(function* () {
      const bedrock = yield* build(BedrockConfig, BedrockConfig.layer, {
        BEDROCK_CREDENTIALS_MODE: "explicit",
        AWS_ACCESS_KEY_ID: "AKIAEXAMPLE",
        AWS_SECRET_ACCESS_KEY: "secret-key",
        AWS_BEARER_TOKEN_BEDROCK: "stub-bedrock-api-key",
      });
      expect(bedrock.credentialsMode).toBe("explicit");
    }),
  );

  it.effect("reads api-key mode's key as Redacted, with no key pair", () =>
    Effect.gen(function* () {
      const bedrock = yield* build(BedrockConfig, BedrockConfig.layer, {
        BEDROCK_CREDENTIALS_MODE: "api-key",
        AWS_BEARER_TOKEN_BEDROCK: "bedrock-api-key-value",
        AWS_ACCESS_KEY_ID: "",
        AWS_SECRET_ACCESS_KEY: "",
        AWS_SESSION_TOKEN: "",
      });
      expect(bedrock.credentialsMode).toBe("api-key");
      expect(Option.map(bedrock.apiKey, Redacted.value)).toEqual(Option.some("bedrock-api-key-value"));
      expect(String(Option.getOrThrow(bedrock.apiKey))).not.toContain("bedrock-api-key-value");
      expect(JSON.stringify(bedrock)).not.toContain("bedrock-api-key-value");
      expect(Option.isNone(bedrock.accessKeyId) && Option.isNone(bedrock.secretAccessKey)).toBe(true);
    }),
  );

  it.effect("dies with ConfigCheckFailed when api-key mode lacks its key", () =>
    Effect.gen(function* () {
      for (const env of [
        { BEDROCK_CREDENTIALS_MODE: "api-key" },
        { BEDROCK_CREDENTIALS_MODE: "api-key", AWS_BEARER_TOKEN_BEDROCK: "" },
      ]) {
        const exit = yield* Effect.exit(build(BedrockConfig, BedrockConfig.layer, env));
        expect(checkFailedKeys(exit)).toEqual(["BEDROCK_CREDENTIALS_MODE", "AWS_BEARER_TOKEN_BEDROCK"]);
      }
    }),
  );

  it.effect("dies with ConfigCheckFailed when api-key mode has the key pair or a session token beside it", () =>
    Effect.gen(function* () {
      const values = {
        key: "PLANTED-api-key-value",
        id: "PLANTED-access-key-id",
        secret: "PLANTED-secret-value",
        token: "PLANTED-session-token",
      };
      for (const mixed of [
        { AWS_ACCESS_KEY_ID: values.id },
        { AWS_SECRET_ACCESS_KEY: values.secret },
        { AWS_SESSION_TOKEN: values.token },
        { AWS_ACCESS_KEY_ID: values.id, AWS_SECRET_ACCESS_KEY: values.secret },
      ]) {
        const exit = yield* Effect.exit(
          build(BedrockConfig, BedrockConfig.layer, {
            BEDROCK_CREDENTIALS_MODE: "api-key",
            AWS_BEARER_TOKEN_BEDROCK: values.key,
            ...mixed,
          }),
        );
        expect(checkFailedKeys(exit)).toEqual([
          "BEDROCK_CREDENTIALS_MODE",
          "AWS_ACCESS_KEY_ID",
          "AWS_SECRET_ACCESS_KEY",
          "AWS_SESSION_TOKEN",
        ]);
        // The message names the variables to clear and quotes no value.
        const failed = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
        const text = `${String((failed as Error | undefined)?.message)} ${Cause.pretty(Exit.isFailure(exit) ? exit.cause : Cause.empty)}`;
        expect(text).toContain("leave AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY and AWS_SESSION_TOKEN unset");
        for (const value of Object.values(values)) expect(text).not.toContain(value);
      }
    }),
  );

  it.effect("refuses an unknown credentials mode", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(build(BedrockConfig, BedrockConfig.layer, { BEDROCK_CREDENTIALS_MODE: "magic" }));
      expect(Exit.isFailure(exit)).toBe(true);
    }),
  );
});

describe("ConfigProvider.fromUnknown", () => {
  it.effect("reads the same keys from a plain object", () =>
    Effect.gen(function* () {
      const server = yield* Effect.provide(
        ServerConfig,
        ServerConfig.layer.pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ PORT: 3100 })))),
      );
      expect(server.port).toBe(3100);
    }),
  );
});

describe("ServerConfig: PORT and PUBLIC_ORIGIN, the names the NixOS module sets (REQ-457)", () => {
  it.effect("reads PORT and PUBLIC_ORIGIN; SERVER_PORT is no longer read", () =>
    Effect.gen(function* () {
      const server = yield* build(ServerConfig, ServerConfig.layer, { PORT: "3001", PUBLIC_ORIGIN: "https://x" });
      expect(server.port).toBe(3001);
      expect(server.publicOrigin).toEqual(Option.some("https://x"));
      const legacy = yield* build(ServerConfig, ServerConfig.layer, { SERVER_PORT: "4000" });
      expect(legacy.port).toBe(3000);
      expect(Option.isNone(legacy.publicOrigin)).toBe(true);
    }),
  );

  it.effect("REQ-451: HOST defaults to 127.0.0.1, an empty HOST too, and a set HOST is read", () =>
    Effect.gen(function* () {
      expect((yield* build(ServerConfig, ServerConfig.layer, {})).host).toBe("127.0.0.1");
      expect((yield* build(ServerConfig, ServerConfig.layer, { HOST: "" })).host).toBe("127.0.0.1");
      expect((yield* build(ServerConfig, ServerConfig.layer, { HOST: "0.0.0.0" })).host).toBe("0.0.0.0");
    }),
  );

  it.effect("an invalid port fails", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(build(ServerConfig, ServerConfig.layer, { PORT: "not-a-port" }));
      expect(Exit.isFailure(exit)).toBe(true);
      expect(Exit.isFailure(yield* Effect.exit(build(ServerConfig, ServerConfig.layer, { PORT: "70000" })))).toBe(true);
    }),
  );
});

describe("OtelConfig: TELEMETRY_EXPORT (REQ-419)", () => {
  it.effect("defaults to true and reads false", () =>
    Effect.gen(function* () {
      expect((yield* build(OtelConfig, OtelConfig.layer, {})).exportEnabled).toBe(true);
      expect((yield* build(OtelConfig, OtelConfig.layer, { TELEMETRY_EXPORT: "false" })).exportEnabled).toBe(false);
      const exit = yield* Effect.exit(build(OtelConfig, OtelConfig.layer, { TELEMETRY_EXPORT: "maybe" }));
      expect(Exit.isFailure(exit)).toBe(true);
    }),
  );
});

describe("AuthConfig: the session secret from $CREDENTIALS_DIRECTORY/session-secret (REQ-416)", () => {
  const dirs: Array<string> = [];
  /** A credentials directory holding `files`. */
  const credentials = (files: Record<string, string>): string => {
    const dir = mkdtempSync(join(tmpdir(), "creds-"));
    dirs.push(dir);
    for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
    return dir;
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  const FILE_SECRET = "f".repeat(40);

  it.effect("reads the file with AUTH_SECRET unset, one trailing newline removed, as Redacted", () =>
    Effect.gen(function* () {
      const auth = yield* build(AuthConfig, AuthConfig.layer, {
        CREDENTIALS_DIRECTORY: credentials({ "session-secret": `${FILE_SECRET}\n` }),
      });
      expect(Redacted.value(auth.secret)).toBe(FILE_SECRET);
      expect(String(auth.secret)).not.toContain(FILE_SECRET);
      const crlf = yield* build(AuthConfig, AuthConfig.layer, {
        CREDENTIALS_DIRECTORY: credentials({ "session-secret": `${FILE_SECRET}\r\n` }),
      });
      expect(Redacted.value(crlf.secret)).toBe(FILE_SECRET);
      // Only one newline: a second one is part of the value.
      const two = yield* build(AuthConfig, AuthConfig.layer, {
        CREDENTIALS_DIRECTORY: credentials({ "session-secret": `${FILE_SECRET}\n\n` }),
      });
      expect(Redacted.value(two.secret)).toBe(`${FILE_SECRET}\n`);
    }),
  );

  it.effect("the file wins over AUTH_SECRET", () =>
    Effect.gen(function* () {
      const auth = yield* build(AuthConfig, AuthConfig.layer, {
        AUTH_SECRET: SECRET,
        CREDENTIALS_DIRECTORY: credentials({ "session-secret": FILE_SECRET }),
      });
      expect(Redacted.value(auth.secret)).toBe(FILE_SECRET);
    }),
  );

  it.effect("a short file secret dies with ConfigCheckFailed naming session-secret, even with AUTH_SECRET set", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        build(AuthConfig, AuthConfig.layer, {
          AUTH_SECRET: SECRET,
          CREDENTIALS_DIRECTORY: credentials({ "session-secret": "short\n" }),
        }),
      );
      expect(checkFailedKeys(exit)).toEqual(["session-secret"]);
    }),
  );

  it.effect("an existing file that cannot be read dies naming session-secret", () =>
    Effect.gen(function* () {
      const dir = credentials({});
      // A directory where the file should be: it exists and cannot be read as a file, whoever runs the test.
      mkdirSync(join(dir, "session-secret"));
      const exit = yield* Effect.exit(build(AuthConfig, AuthConfig.layer, { CREDENTIALS_DIRECTORY: dir }));
      expect(checkFailedKeys(exit)).toEqual(["session-secret"]);
    }),
  );

  it.effect("the bootstrap's directory holds only seed-passwords: AUTH_SECRET is used", () =>
    Effect.gen(function* () {
      const auth = yield* build(AuthConfig, AuthConfig.layer, {
        AUTH_SECRET: SECRET,
        CREDENTIALS_DIRECTORY: credentials({ "seed-passwords": "mert.kaya=x\n" }),
      });
      expect(Redacted.value(auth.secret)).toBe(SECRET);
      const missing = yield* Effect.exit(
        build(AuthConfig, AuthConfig.layer, {
          CREDENTIALS_DIRECTORY: credentials({ "seed-passwords": "mert.kaya=x\n" }),
        }),
      );
      expect(checkFailedKeys(missing)).toEqual(["AUTH_SECRET"]);
    }),
  );
});

describe("AuthConfig: the cookie is Secure under an https public origin (REQ-458)", () => {
  it.effect("PUBLIC_ORIGIN=https://… sets cookieSecure; http://… or unset falls back to AUTH_COOKIE_SECURE", () =>
    Effect.gen(function* () {
      const https = yield* build(AuthConfig, AuthConfig.layer, {
        AUTH_SECRET: SECRET,
        PUBLIC_ORIGIN: "https://kernel.techmr.org",
      });
      expect(https.cookieSecure).toBe(true);
      const http = yield* build(AuthConfig, AuthConfig.layer, { AUTH_SECRET: SECRET, PUBLIC_ORIGIN: "http://x.test" });
      expect(http.cookieSecure).toBe(false);
      const unset = yield* build(AuthConfig, AuthConfig.layer, { AUTH_SECRET: SECRET });
      expect(unset.cookieSecure).toBe(false);
      const forced = yield* build(AuthConfig, AuthConfig.layer, {
        AUTH_SECRET: SECRET,
        PUBLIC_ORIGIN: "http://x.test",
        AUTH_COOKIE_SECURE: "true",
      });
      expect(forced.cookieSecure).toBe(true);
    }),
  );

  it.effect("NODE_ENV=production is satisfied by an https origin", () =>
    Effect.gen(function* () {
      const auth = yield* build(AuthConfig, AuthConfig.layer, {
        AUTH_SECRET: SECRET,
        NODE_ENV: "production",
        PUBLIC_ORIGIN: "https://kernel.techmr.org",
      });
      expect(auth.cookieSecure).toBe(true);
    }),
  );
});
