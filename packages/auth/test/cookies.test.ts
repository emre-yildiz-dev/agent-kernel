import {
  HOST_PREFIXED_SESSION_COOKIE,
  PLAIN_SESSION_COOKIE,
  readCookie,
  sessionCookieNames,
} from "@kernel/auth/policy/cookies";
import { describe, expect, it } from "vitest";

describe("sessionCookieNames", () => {
  it("prefers the __Host- name in secure mode but still accepts the plain one", () => {
    expect(sessionCookieNames(true)).toEqual([HOST_PREFIXED_SESSION_COOKIE, PLAIN_SESSION_COOKIE]);
  });

  it("offers only the plain name in insecure mode, because Chrome and Safari refuse __Host- over http", () => {
    expect(sessionCookieNames(false)).toEqual([PLAIN_SESSION_COOKIE]);
  });

  it("lists the name to write first, pinned to its literal spelling", () => {
    expect(sessionCookieNames(true)[0]).toBe("__Host-session");
    expect(sessionCookieNames(false)[0]).toBe("session");
  });
});

describe("readCookie", () => {
  const names = sessionCookieNames(true);

  it("reads a single cookie", () => {
    expect(readCookie("session=abc", names)).toBe("abc");
  });

  it("reads a __Host- prefixed cookie", () => {
    expect(readCookie("__Host-session=abc", names)).toBe("abc");
  });

  it("prefers the prefixed cookie when both are present", () => {
    expect(readCookie("session=plain; __Host-session=prefixed", names)).toBe("prefixed");
  });

  it("finds a cookie among many", () => {
    expect(readCookie("a=1; session=abc; b=2", names)).toBe("abc");
  });

  it("tolerates absent whitespace after semicolons", () => {
    expect(readCookie("a=1;session=abc;b=2", names)).toBe("abc");
  });

  it("tolerates extra whitespace", () => {
    expect(readCookie("a=1;   session=abc", names)).toBe("abc");
  });

  it("trims surrounding whitespace from the value", () => {
    expect(readCookie("a=1; session= abc ", names)).toBe("abc");
  });

  it("returns null when absent", () => {
    expect(readCookie("a=1; b=2", names)).toBeNull();
  });

  it("returns null for an empty header", () => {
    expect(readCookie("", names)).toBeNull();
  });

  it("does not match a cookie whose name merely ends with the target", () => {
    expect(readCookie("notsession=abc", names)).toBeNull();
  });

  it("does not match a cookie whose name merely starts with the target", () => {
    expect(readCookie("sessionid=abc", names)).toBeNull();
  });

  it("ignores a segment with no '=' instead of treating it as a bare name", () => {
    expect(readCookie("sessionx; a=1", names)).toBeNull();
  });

  it("returns an empty string for a present but empty cookie, distinguishing it from absent", () => {
    expect(readCookie("session=", names)).toBe("");
  });

  it("does not treat a regex metacharacter in a cookie name as a pattern", () => {
    expect(readCookie("session=abc", ["se.sion"])).toBeNull();
  });

  it("returns the first occurrence when a name is duplicated", () => {
    expect(readCookie("session=first; session=second", names)).toBe("first");
  });
});
