import { needsRehash, parsePhc } from "@kernel/auth/policy/phc";
import { describe, expect, it } from "vitest";

// Captured from `Bun.password.hash(pw, { algorithm: "argon2id", memoryCost, timeCost })`.
const HASH_M65536_T3 =
  "$argon2id$v=19$m=65536,t=3,p=1$v/PCd56draxR2pZR8/yZJo1zk7JTBjCGo+kCjzYGoKc$SHD++MUkV0YQL/o6+lkNNcWYoE18RzeyDN20T8+zlwA";
const HASH_M19456_T2 =
  "$argon2id$v=19$m=19456,t=2,p=1$v/PCd56draxR2pZR8/yZJo1zk7JTBjCGo+kCjzYGoKc$SHD++MUkV0YQL/o6+lkNNcWYoE18RzeyDN20T8+zlwA";

const TARGET = { memoryCost: 65536, timeCost: 3, parallelism: 1 } as const;

describe("parsePhc", () => {
  it("parses a Bun-produced argon2id string", () => {
    expect(parsePhc(HASH_M65536_T3)).toEqual({
      algorithm: "argon2id",
      version: 19,
      memoryCost: 65536,
      timeCost: 3,
      parallelism: 1,
    });
  });

  it("parses parameters in any order", () => {
    const reordered = "$argon2id$v=19$t=3,p=1,m=65536$c2FsdA$aGFzaA";
    expect(parsePhc(reordered)?.memoryCost).toBe(65536);
    expect(parsePhc(reordered)?.timeCost).toBe(3);
  });

  it("returns null for a bcrypt hash", () => {
    expect(parsePhc("$2b$12$abcdefghijklmnopqrstuv")).toBeNull();
  });

  it("returns null for a scrypt hash from an earlier design", () => {
    expect(parsePhc("scrypt$16$8$1$c2FsdA$aGFzaA")).toBeNull();
  });

  it.each([
    ["empty string", ""],
    ["no leading dollar", "argon2id$v=19$m=65536,t=3,p=1$c2FsdA$aGFzaA"],
    ["too few segments", "$argon2id$v=19$m=65536,t=3,p=1"],
    ["missing m parameter", "$argon2id$v=19$t=3,p=1$c2FsdA$aGFzaA"],
    ["missing t parameter", "$argon2id$v=19$m=65536,p=1$c2FsdA$aGFzaA"],
    ["missing p parameter", "$argon2id$v=19$m=65536,t=3$c2FsdA$aGFzaA"],
    ["non-numeric m", "$argon2id$v=19$m=abc,t=3,p=1$c2FsdA$aGFzaA"],
    ["negative m", "$argon2id$v=19$m=-1,t=3,p=1$c2FsdA$aGFzaA"],
    ["zero t", "$argon2id$v=19$m=65536,t=0,p=1$c2FsdA$aGFzaA"],
    ["unknown algorithm", "$argon2x$v=19$m=65536,t=3,p=1$c2FsdA$aGFzaA"],
    // Dropping the version segment leaves only five "$"-segments, so this is
    // rejected by the segment-count guard and never reaches the version check.
    // The two cases below are the ones that actually exercise that check.
    ["a dropped version segment, leaving five segments", "$argon2id$m=65536,t=3,p=1$c2FsdA$aGFzaA"],
    ["a version segment without the v= prefix", "$argon2id$19$m=65536,t=3,p=1$c2FsdA$aGFzaA"],
    ["a non-numeric version", "$argon2id$v=abc$m=65536,t=3,p=1$c2FsdA$aGFzaA"],
    ["empty salt", "$argon2id$v=19$m=65536,t=3,p=1$$aGFzaA"],
    ["empty hash", "$argon2id$v=19$m=65536,t=3,p=1$c2FsdA$"],
    ["a parameter pair with no equals sign", "$argon2id$v=19$m65536,t=3,p=1$c2FsdA$aGFzaA"],
    ["a parameter pair with an empty name", "$argon2id$v=19$=65536,t=3,p=1$c2FsdA$aGFzaA"],
  ])("returns null for %s", (_label, input) => {
    expect(parsePhc(input)).toBeNull();
  });
});

describe("needsRehash", () => {
  it("is false when the stored hash already matches the target", () => {
    expect(needsRehash(HASH_M65536_T3, TARGET)).toBe(false);
  });

  it("is true when the stored memoryCost is below the target", () => {
    expect(needsRehash(HASH_M19456_T2, TARGET)).toBe(true);
  });

  it("is true when only timeCost is below the target", () => {
    const h = "$argon2id$v=19$m=65536,t=2,p=1$c2FsdA$aGFzaA";
    expect(needsRehash(h, TARGET)).toBe(true);
  });

  it("is true when only parallelism is below the target", () => {
    const h = "$argon2id$v=19$m=65536,t=3,p=1$c2FsdA$aGFzaA";
    expect(needsRehash(h, { ...TARGET, parallelism: 2 })).toBe(true);
  });

  it("is FALSE when stored parameters exceed the target, so a config downgrade never weakens a stored hash", () => {
    const stronger = "$argon2id$v=19$m=131072,t=4,p=2$c2FsdA$aGFzaA";
    expect(needsRehash(stronger, TARGET)).toBe(false);
  });

  it("is true for an unparseable hash, so legacy or corrupt formats are upgraded on the next sign-in", () => {
    expect(needsRehash("$2b$12$abcdefghijklmnopqrstuv", TARGET)).toBe(true);
    expect(needsRehash("", TARGET)).toBe(true);
  });

  it("is true when the argon2 variant is not argon2id", () => {
    const argon2i = "$argon2i$v=19$m=65536,t=3,p=1$c2FsdA$aGFzaA";
    expect(needsRehash(argon2i, TARGET)).toBe(true);
  });
});
