/**
 * The invite token's codec (story 105, REQ-618, REQ-619, AD-25 rule 6): its six fields, the key for invites only, every
 * refusal reason, the 14-day cap and the constant-time comparison. Secrets are random per run.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { describe, expect, it } from "@effect/vitest";
import {
  INVITE_MAX_SECONDS,
  INVITE_PURPOSE,
  inviteKey,
  issueInvite,
  isValidLabel,
  verifyInvite,
} from "@kernel/auth/invite/inviteToken";
import { Option } from "effect";
import { vi } from "vitest";

// `timingSafeEqual` wrapped, so the test sees each comparison; it still compares.
vi.mock("node:crypto", async (original) => {
  const actual = await original<typeof import("node:crypto")>();
  return { ...actual, timingSafeEqual: vi.fn(actual.timingSafeEqual) };
});

const SECRET = randomBytes(32).toString("base64url");
const ORIGIN = "https://kernel.example.test";
const ISSUED = 1_800_000_000;
const DAY = 24 * 60 * 60;

const issue = (overrides: Partial<Parameters<typeof issueInvite>[0]> = {}) =>
  issueInvite({
    secret: SECRET,
    origin: ORIGIN,
    user: "ayse.demir",
    label: "Interviewer A",
    issuedAt: ISSUED,
    expiresAt: ISSUED + 7 * DAY,
    ...overrides,
  });

const token = (overrides: Partial<Parameters<typeof issueInvite>[0]> = {}): string => {
  const issued = issue(overrides);
  if (Option.isNone(issued)) throw new Error("not issued");
  return issued.value;
};

const at = (seconds: number) => new Date(seconds * 1000);

const verify = (
  value: string,
  overrides: Partial<{ secret: string; origin: string; now: Date; notBefore: Option.Option<Date> }> = {},
) =>
  verifyInvite(value, {
    secret: SECRET,
    origin: ORIGIN,
    now: at(ISSUED + 60),
    notBefore: Option.none(),
    ...overrides,
  });

/** A token over any payload, MACed with `key`: the forgeries below. */
const signed = (payload: unknown, key: Buffer | string = inviteKey(SECRET)) => {
  const part = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${part}.${createHmac("sha256", key).update(part).digest("base64url")}`;
};

const claims = {
  p: INVITE_PURPOSE,
  o: ORIGIN,
  u: "ayse.demir",
  l: "Interviewer A",
  iat: ISSUED,
  exp: ISSUED + 7 * DAY,
};

describe("a good token (REQ-618)", () => {
  it("carries all six fields, readable from the printed token, and verifies", () => {
    const value = token();
    const [payload] = value.split(".");
    expect(JSON.parse(Buffer.from(payload ?? "", "base64url").toString("utf8"))).toEqual(claims);
    expect(verify(value)).toEqual(
      Option.some({
        origin: ORIGIN,
        user: "ayse.demir",
        label: "Interviewer A",
        issuedAt: ISSUED,
        expiresAt: ISSUED + 7 * DAY,
      }),
    );
  });

  it("compares origins as URL origins: a trailing slash on either side is the same origin", () => {
    expect(Option.isSome(verify(token({ origin: `${ORIGIN}/` })))).toBe(true);
    expect(Option.isSome(verify(token(), { origin: `${ORIGIN}/` }))).toBe(true);
  });

  it("is valid up to a second before its expiry and from its issue time, with 60 s of clock skew", () => {
    const value = token();
    expect(Option.isSome(verify(value, { now: at(ISSUED + 7 * DAY - 1) }))).toBe(true);
    expect(Option.isSome(verify(value, { now: at(ISSUED - 60) }))).toBe(true);
    expect(Option.isNone(verify(value, { now: at(ISSUED - 61) }))).toBe(true);
  });

  it("at 14 days exactly is issued and verified; at 14 days and a second it is neither", () => {
    expect(Option.isSome(verify(token({ expiresAt: ISSUED + INVITE_MAX_SECONDS })))).toBe(true);
    expect(Option.isNone(issue({ expiresAt: ISSUED + INVITE_MAX_SECONDS + 1 }))).toBe(true);
    expect(Option.isNone(verify(signed({ ...claims, exp: ISSUED + INVITE_MAX_SECONDS + 1 })))).toBe(true);
  });
});

describe("refused (REQ-619, REQ-623)", () => {
  it("a token MACed with the raw session secret: same payload, other key", () => {
    const raw = signed(claims, SECRET);
    // Control: the same payload under the invite key verifies, so only the key differs.
    expect(Option.isSome(verify(signed(claims)))).toBe(true);
    expect(Option.isNone(verify(raw))).toBe(true);
  });

  it("a token MACed with the session tokens' own subkey", () => {
    const sessionKey = createHmac("sha256", SECRET).update("auth:session-hmac:v1").digest();
    expect(Option.isNone(verify(signed(claims, sessionKey)))).toBe(true);
  });

  it("a token signed under another secret", () => {
    expect(Option.isNone(verify(token(), { secret: randomBytes(32).toString("base64url") }))).toBe(true);
  });

  it("a tampered payload or MAC", () => {
    const value = token();
    const [payload, mac] = value.split(".") as [string, string];
    const flip = (s: string, i: number) => `${s.slice(0, i)}${s[i] === "A" ? "B" : "A"}${s.slice(i + 1)}`;
    expect(Option.isNone(verify(`${flip(payload, 5)}.${mac}`))).toBe(true);
    expect(Option.isNone(verify(`${payload}.${flip(mac, 3)}`))).toBe(true);
    expect(Option.isNone(verify(`${payload}.${mac.slice(0, -1)}`))).toBe(true);
  });

  it("malformed: empty, one part, three parts, empty parts, not JSON, not the claims", () => {
    for (const value of ["", "abc", "a.b.c", ".x", "x.", "."]) expect(Option.isNone(verify(value))).toBe(true);
    const notJson = "bm90LWpzb24";
    const mac = createHmac("sha256", inviteKey(SECRET)).update(notJson).digest("base64url");
    expect(Option.isNone(verify(`${notJson}.${mac}`))).toBe(true);
    expect(Option.isNone(verify(signed({ ...claims, iat: "now" })))).toBe(true);
    expect(Option.isNone(verify(signed({ ...claims, u: "" })))).toBe(true);
    expect(Option.isNone(verify(signed([1, 2, 3])))).toBe(true);
  });

  it("expired", () => {
    expect(Option.isNone(verify(token(), { now: at(ISSUED + 7 * DAY) }))).toBe(true);
  });

  it("issued before the not-before time; one issued at or after it passes", () => {
    expect(Option.isNone(verify(token(), { notBefore: Option.some(at(ISSUED + 1)) }))).toBe(true);
    expect(Option.isSome(verify(token(), { notBefore: Option.some(at(ISSUED)) }))).toBe(true);
  });

  it("another origin", () => {
    expect(Option.isNone(verify(token(), { origin: "https://live.kernel.example.test" }))).toBe(true);
    expect(Option.isNone(verify(token({ origin: "http://kernel.example.test" })))).toBe(true);
  });

  it("another purpose", () => {
    expect(Option.isNone(verify(signed({ ...claims, p: "session-v1" })))).toBe(true);
  });

  it("an expiry not after the issue time, and an issue time over 60 s ahead", () => {
    expect(Option.isNone(verify(signed({ ...claims, exp: ISSUED })))).toBe(true);
    expect(Option.isNone(verify(signed({ ...claims, iat: ISSUED + 120 }), { now: at(ISSUED) }))).toBe(true);
  });

  it("a label that is empty, too long or holds a control character", () => {
    for (const l of ["", "x".repeat(81), "line\nbreak", "tab\there", "del\u007f"]) {
      expect(isValidLabel(l)).toBe(false);
      expect(Option.isNone(issue({ label: l }))).toBe(true);
      expect(Option.isNone(verify(signed({ ...claims, l })))).toBe(true);
    }
    expect(isValidLabel("x".repeat(80))).toBe(true);
    expect(isValidLabel("Görüşmeci Ç")).toBe(true);
  });
});

describe("issue refuses (REQ-618 days)", () => {
  it("a life of zero or less, a fractional time, an empty user, an origin that is not a URL", () => {
    expect(Option.isNone(issue({ expiresAt: ISSUED }))).toBe(true);
    expect(Option.isNone(issue({ expiresAt: ISSUED - 1 }))).toBe(true);
    expect(Option.isNone(issue({ expiresAt: ISSUED + 1.5 }))).toBe(true);
    expect(Option.isNone(issue({ user: "" }))).toBe(true);
    expect(Option.isNone(issue({ origin: "kernel.example.test" }))).toBe(true);
  });
});

describe("the MAC comparison", () => {
  it("uses timingSafeEqual on buffers of equal length", () => {
    const spy = vi.mocked(timingSafeEqual);
    spy.mockClear();
    const value = token();
    expect(Option.isSome(verify(value))).toBe(true);
    const [payload] = value.split(".");
    expect(Option.isNone(verify(`${payload}.${"A".repeat(43)}`))).toBe(true);
    // A MAC of another length is refused before the comparison, which would throw.
    expect(Option.isNone(verify(`${payload}.AAAA`))).toBe(true);
    expect(spy).toHaveBeenCalledTimes(2);
    for (const [a, b] of spy.mock.calls) expect((a as Buffer).length).toBe((b as Buffer).length);
  });
});
