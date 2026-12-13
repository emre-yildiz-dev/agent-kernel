import { checkPassword, DEFAULT_PASSWORD_POLICY } from "@kernel/auth/policy/password";
import { describe, expect, it } from "vitest";

describe("checkPassword", () => {
  it("accepts a password at the minimum length", () => {
    expect(checkPassword("a".repeat(DEFAULT_PASSWORD_POLICY.minLength))).toEqual([]);
  });

  it("rejects a password one character below the minimum", () => {
    expect(checkPassword("a".repeat(DEFAULT_PASSWORD_POLICY.minLength - 1))).toEqual(["too_short"]);
  });

  it("rejects an empty password as too short", () => {
    expect(checkPassword("")).toEqual(["too_short"]);
  });

  it("accepts a password at the maximum length", () => {
    expect(checkPassword("a".repeat(DEFAULT_PASSWORD_POLICY.maxLength))).toEqual([]);
  });

  it("rejects a password one character above the maximum", () => {
    expect(checkPassword("a".repeat(DEFAULT_PASSWORD_POLICY.maxLength + 1))).toEqual(["too_long"]);
  });

  it("measures length in UTF-16 code units so multi-byte input cannot bypass the cap", () => {
    const emoji = "\u{1F600}".repeat(DEFAULT_PASSWORD_POLICY.maxLength);
    expect(checkPassword(emoji)).toEqual(["too_long"]);
  });

  it("honours a custom policy", () => {
    expect(checkPassword("abc", { minLength: 2, maxLength: 4 })).toEqual([]);
    expect(checkPassword("a", { minLength: 2, maxLength: 4 })).toEqual(["too_short"]);
    expect(checkPassword("abcde", { minLength: 2, maxLength: 4 })).toEqual(["too_long"]);
  });

  it("never returns both too_short and too_long", () => {
    const violations = checkPassword("abc", { minLength: 10, maxLength: 2 });
    expect(violations.length).toBeLessThanOrEqual(1);
  });

  it("does not trim, because leading and trailing spaces are legitimate password characters", () => {
    expect(checkPassword(`  ${"a".repeat(DEFAULT_PASSWORD_POLICY.minLength)}  `)).toEqual([]);
  });
});
