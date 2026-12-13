/**
 * The bootstrap's configuration (story 73): the seed passwords (REQ-425, REQ-442), the hasher's settings without the
 * session secret (REQ-460), and `MODE`, `ANCHOR_DATE` and the models file with its decimal prices (REQ-441).
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Layer, Option, Redacted } from "effect";
import { AuthConfig } from "../src/AuthConfig.js";
import { BootstrapConfig, microUsdPerMillionOf, modeOf } from "../src/BootstrapConfig.js";
import { PasswordHashConfig } from "../src/PasswordHashConfig.js";
import { DEFAULT_SEED_PASSWORD, parseSeedPasswords, SeedConfig } from "../src/SeedConfig.js";
import { build, checkFailedKeys, SECRET } from "./helpers.js";

const dirs: Array<string> = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "seed-config-"));
  dirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** A credentials directory holding `seed-passwords` with `text`. */
const credentials = (text: string) => {
  const dir = tempDir();
  writeFileSync(join(dir, "seed-passwords"), text);
  return dir;
};

const plain = (map: ReadonlyMap<string, Redacted.Redacted<string>> | undefined) =>
  map === undefined ? undefined : Object.fromEntries([...map].map(([name, p]) => [name, Redacted.value(p)]));

describe("parseSeedPasswords", () => {
  it("splits each line at the first =, strips \\r and skips blank lines", () => {
    expect(plain(parseSeedPasswords("mert.kaya=a=b=c\r\n\r\n  \nelif.sahin=pw2\n"))).toEqual({
      "mert.kaya": "a=b=c",
      "elif.sahin": "pw2",
    });
  });

  it("refuses a line with no =, an empty name or password, and a repeated name", () => {
    expect(parseSeedPasswords("mert.kaya\n")).toBeUndefined();
    expect(parseSeedPasswords("=pw\n")).toBeUndefined();
    expect(parseSeedPasswords("mert.kaya=\n")).toBeUndefined();
    expect(parseSeedPasswords("mert.kaya=a\nmert.kaya=b\n")).toBeUndefined();
  });
});

describe("SeedConfig", () => {
  it.effect("shared: SEED_USER_PASSWORD or the default, and the allow flag false unless set", () =>
    Effect.gen(function* () {
      const unset = yield* build(SeedConfig, SeedConfig.layer, {});
      expect(unset.allowDefaultPassword).toBe(false);
      expect(unset.passwords._tag === "Shared" && Redacted.value(unset.passwords.password)).toBe(DEFAULT_SEED_PASSWORD);
      const blank = yield* build(SeedConfig, SeedConfig.layer, { ALLOW_DEFAULT_SEED_PASSWORD: "" });
      expect(blank.allowDefaultPassword).toBe(false);
      const allowed = yield* build(SeedConfig, SeedConfig.layer, { ALLOW_DEFAULT_SEED_PASSWORD: "true" });
      expect(allowed.allowDefaultPassword).toBe(true);
    }),
  );

  it.effect("file: CREDENTIALS_DIRECTORY wins over SEED_USER_PASSWORD and keeps each password Redacted", () =>
    Effect.gen(function* () {
      const dir = credentials("mert.kaya=first-password-1\nelif.sahin=second=password\n");
      const seed = yield* build(SeedConfig, SeedConfig.layer, {
        CREDENTIALS_DIRECTORY: dir,
        SEED_USER_PASSWORD: "ignored-password",
      });
      expect(seed.passwords._tag).toBe("File");
      if (seed.passwords._tag === "File") {
        expect(plain(seed.passwords.byName)).toEqual({
          "mert.kaya": "first-password-1",
          "elif.sahin": "second=password",
        });
      }
      expect(JSON.stringify(seed)).not.toContain("first-password-1");
    }),
  );

  it.effect("a missing file dies naming CREDENTIALS_DIRECTORY", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(build(SeedConfig, SeedConfig.layer, { CREDENTIALS_DIRECTORY: tempDir() }));
      expect(checkFailedKeys(exit)).toEqual(["CREDENTIALS_DIRECTORY"]);
    }),
  );

  it.effect("a malformed or duplicate line dies naming seed-passwords, quoting no value", () =>
    Effect.gen(function* () {
      for (const text of ["no-equals-secret-x\n", "a=secret-x\na=secret-y\n"]) {
        const exit = yield* Effect.exit(
          build(SeedConfig, SeedConfig.layer, { CREDENTIALS_DIRECTORY: credentials(text) }),
        );
        expect(checkFailedKeys(exit)).toEqual(["seed-passwords"]);
        expect(JSON.stringify(exit)).not.toContain("secret-x");
      }
    }),
  );
});

describe("PasswordHashConfig", () => {
  it.effect("builds with AUTH_SECRET unset, with AuthConfig's defaults", () =>
    Effect.gen(function* () {
      const config = yield* build(PasswordHashConfig, PasswordHashConfig.layer, {});
      expect(config).toEqual({ argon2MemoryCost: 65536, argon2TimeCost: 3, argon2Parallelism: 1, hashConcurrency: 4 });
      const low = yield* build(PasswordHashConfig, PasswordHashConfig.layer, {
        AUTH_ARGON2_MEMORY_COST: "8192",
        AUTH_ARGON2_TIME_COST: "1",
      });
      expect(low.argon2MemoryCost).toBe(8192);
      expect(low.argon2TimeCost).toBe(1);
    }),
  );

  it.effect("fromAuthConfig copies the hasher's settings out of AuthConfig", () =>
    Effect.gen(function* () {
      const config = yield* build(
        PasswordHashConfig,
        PasswordHashConfig.fromAuthConfig.pipe(Layer.provide(AuthConfig.layer)),
        { AUTH_SECRET: SECRET, AUTH_ARGON2_TIME_COST: "2" },
      );
      expect(config.argon2TimeCost).toBe(2);
      expect(Object.keys(config).sort()).toEqual([
        "argon2MemoryCost",
        "argon2Parallelism",
        "argon2TimeCost",
        "hashConcurrency",
      ]);
    }),
  );
});

describe("microUsdPerMillionOf", () => {
  it("turns decimal USD into integer micro-USD exactly", () => {
    expect(microUsdPerMillionOf("0.25")).toBe(250000);
    expect(microUsdPerMillionOf("3")).toBe(3000000);
    expect(microUsdPerMillionOf("1.25")).toBe(1250000);
    expect(microUsdPerMillionOf("0.000001")).toBe(1);
    expect(microUsdPerMillionOf("15.5")).toBe(15500000);
    expect(microUsdPerMillionOf("0")).toBe(0);
  });

  it("refuses more than 6 decimals, a sign, an exponent and junk", () => {
    for (const text of ["0.0000001", "-1", "+1", "1e3", "", ".5", "1.", " 1", "abc", "1,5"]) {
      expect(microUsdPerMillionOf(text)).toBeUndefined();
    }
  });
});

describe("BootstrapConfig", () => {
  it("modeOf reads live, simulation and sim", () => {
    expect(modeOf("live")).toBe("live");
    expect(modeOf("simulation")).toBe("simulation");
    expect(modeOf("sim")).toBe("simulation");
    expect(modeOf("LIVE")).toBeUndefined();
  });

  it.effect("blank values count as unset", () =>
    Effect.gen(function* () {
      const config = yield* build(BootstrapConfig, BootstrapConfig.layer, {
        MODE: "",
        ANCHOR_DATE: "",
        MODELS_FILE: "",
      });
      expect(Option.isNone(config.mode)).toBe(true);
      expect(Option.isNone(config.anchorDate)).toBe(true);
      expect(config.models).toEqual({ _tag: "None" });
    }),
  );

  it.effect("reads MODE, ANCHOR_DATE and a well-formed models file", () =>
    Effect.gen(function* () {
      const dir = tempDir();
      const file = join(dir, "models.json");
      const entry = { reference: "scripted:student-a", inputPrice: "0.25", outputPrice: "1.25", maxOutputTokens: 4096 };
      writeFileSync(file, JSON.stringify({ student: entry, teacher: entry, scoring: entry }));
      const config = yield* build(BootstrapConfig, BootstrapConfig.layer, {
        MODE: "sim",
        ANCHOR_DATE: "2026-11-26",
        MODELS_FILE: file,
      });
      expect(config.mode).toEqual(Option.some("sim"));
      expect(config.anchorDate).toEqual(Option.some("2026-11-26"));
      expect(config.models).toEqual({ _tag: "Read", models: { student: entry, teacher: entry, scoring: entry } });
    }),
  );

  it.effect("a missing, non-JSON or misshapen models file is Refused, not a defect", () =>
    Effect.gen(function* () {
      const dir = tempDir();
      const notJson = join(dir, "a.json");
      writeFileSync(notJson, "{ nope");
      const misshapen = join(dir, "b.json");
      writeFileSync(misshapen, JSON.stringify({ student: { reference: "x" } }));
      // REQ-515: every field but the maximum output: refused.
      const noMaximum = join(dir, "c.json");
      const entry = { reference: "scripted:student-a", inputPrice: "0.25", outputPrice: "1.25" };
      writeFileSync(noMaximum, JSON.stringify({ student: entry, teacher: entry, scoring: entry }));
      for (const path of [join(dir, "missing.json"), notJson, misshapen, noMaximum]) {
        const exit = yield* Effect.exit(build(BootstrapConfig, BootstrapConfig.layer, { MODELS_FILE: path }));
        expect(Exit.isSuccess(exit)).toBe(true);
        if (Exit.isSuccess(exit)) expect(exit.value.models).toEqual({ _tag: "Refused" });
      }
    }),
  );
});
