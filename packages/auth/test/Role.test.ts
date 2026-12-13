import { roleOf } from "@kernel/auth/Role";
import { Option } from "effect";
import { describe, expect, it } from "vitest";

describe("roleOf", () => {
  it.each(["employee", "finance", "operator"])("decodes %s", (role) => {
    expect(Option.getOrThrow(roleOf(role))).toBe(role);
  });

  it.each(["admin", "user", "Operator", "", " operator"])("refuses %j", (text) => {
    expect(Option.isNone(roleOf(text))).toBe(true);
  });
});
