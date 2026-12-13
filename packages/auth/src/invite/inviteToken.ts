/**
 * The invite link's token (story 105, AD-25 rule 6): issued by the CLI, checked by the server. Pure: `node:crypto` and
 * `Schema`, no service, no clock; the caller passes the time.
 *
 * Token: `base64url(JSON {p, o, u, l, iat, exp})` + `.` + `base64url(HMAC-SHA256(key, payloadPart))`, where
 * `key = HMAC-SHA256(secret, "invite-v1")`: a key for invites only, so no other use of the session secret (the session
 * tokens' own subkey among them) shares key material, and a token signed with the raw secret is refused. Times are
 * whole seconds since the epoch. `p` is the purpose, `o` the instance's public origin, `u` the stored user name, `l`
 * the label of whom it is meant for.
 *
 * The token names the user by name, so nothing is stored for it: no table, no store. Any failure of `verifyInvite` is
 * `Option.none()`: the reason is never surfaced, so a caller can only refuse.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { Option, Schema } from "effect";

/** The purpose a token names, and the label of the key derivation. */
export const INVITE_PURPOSE = "invite-v1";

/** The longest life a token may have: 14 days, in seconds. */
export const INVITE_MAX_SECONDS = 14 * 24 * 60 * 60;

/** How far in the future an issue time may lie, for a CLI clock a little ahead of the server's. */
export const INVITE_CLOCK_SKEW_SECONDS = 60;

/** The longest label, in characters. */
export const INVITE_LABEL_MAX = 80;

/** What a good token names. */
export interface InviteClaims {
  readonly origin: string;
  /** The user's stored name. */
  readonly user: string;
  readonly label: string;
  /** Seconds since the epoch. */
  readonly issuedAt: number;
  /** Seconds since the epoch. */
  readonly expiresAt: number;
}

const Claims = Schema.Struct({
  p: Schema.String,
  o: Schema.String,
  u: Schema.NonEmptyString,
  l: Schema.String,
  iat: Schema.Int,
  exp: Schema.Int,
});

const decodeClaims = Schema.decodeUnknownOption(Claims);

// biome-ignore lint/suspicious/noControlCharactersInRegex: the control characters are what this refuses.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;

/** A label is 1 to 80 characters with no control character. */
export const isValidLabel = (label: string): boolean => {
  const length = [...label].length;
  return length >= 1 && length <= INVITE_LABEL_MAX && !CONTROL.test(label);
};

/** `new URL(x).origin`, or none when `x` is not an absolute URL; trailing slash and path are dropped. */
export const originOf = (url: string): Option.Option<string> => {
  try {
    const origin = new URL(url).origin;
    return origin === "null" ? Option.none() : Option.some(origin);
  } catch {
    return Option.none();
  }
};

/** The key for invites only: `HMAC-SHA256(secret, "invite-v1")`. Never the raw secret. */
export const inviteKey = (secret: string): Buffer => createHmac("sha256", secret).update(INVITE_PURPOSE).digest();

const macOf = (key: Buffer, payloadPart: string): string =>
  createHmac("sha256", key).update(payloadPart).digest("base64url");

/**
 * A token for `user` at `origin`, valid from `issuedAt` to `expiresAt` (seconds). None when the label is not valid,
 * the user is empty, the origin is not an absolute URL, or the life is not between one second and 14 days.
 */
export const issueInvite = (input: {
  readonly secret: string;
  readonly origin: string;
  readonly user: string;
  readonly label: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
}): Option.Option<string> => {
  const origin = originOf(input.origin);
  if (Option.isNone(origin)) return Option.none();
  if (input.user.length === 0 || !isValidLabel(input.label)) return Option.none();
  if (!Number.isInteger(input.issuedAt) || !Number.isInteger(input.expiresAt)) return Option.none();
  const life = input.expiresAt - input.issuedAt;
  if (life <= 0 || life > INVITE_MAX_SECONDS) return Option.none();
  const payloadPart = Buffer.from(
    JSON.stringify({
      p: INVITE_PURPOSE,
      o: origin.value,
      u: input.user,
      l: input.label,
      iat: input.issuedAt,
      exp: input.expiresAt,
    }),
    "utf8",
  ).toString("base64url");
  return Option.some(`${payloadPart}.${macOf(inviteKey(input.secret), payloadPart)}`);
};

/**
 * The claims of a good token, or none. In order: two non-empty parts; the MAC under the invite key, compared in
 * constant time; the payload as JSON of the claims' Schema; the purpose; the origin (both sides as `URL.origin`);
 * a life of at most 14 days; `now` before the expiry; the issue time not before `notBefore`; the issue time not more
 * than 60 s ahead of `now`.
 */
export const verifyInvite = (
  token: string,
  options: {
    readonly secret: string;
    readonly origin: string;
    readonly now: Date;
    readonly notBefore: Option.Option<Date>;
  },
): Option.Option<InviteClaims> => {
  const parts = token.split(".");
  if (parts.length !== 2) return Option.none();
  const [payloadPart, macPart] = parts as [string, string];
  if (payloadPart.length === 0 || macPart.length === 0) return Option.none();

  const expected = Buffer.from(macOf(inviteKey(options.secret), payloadPart));
  const actual = Buffer.from(macPart);
  // timingSafeEqual throws on unequal lengths: compare them first and refuse.
  if (expected.length !== actual.length) return Option.none();
  if (!timingSafeEqual(expected, actual)) return Option.none();

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8"));
  } catch {
    return Option.none();
  }
  const claims = decodeClaims(parsed);
  if (Option.isNone(claims)) return Option.none();
  const { p, o, u, l, iat, exp } = claims.value;

  if (p !== INVITE_PURPOSE) return Option.none();
  const expectedOrigin = originOf(options.origin);
  const tokenOrigin = originOf(o);
  if (Option.isNone(expectedOrigin) || Option.isNone(tokenOrigin) || tokenOrigin.value !== expectedOrigin.value) {
    return Option.none();
  }
  if (!isValidLabel(l)) return Option.none();
  if (exp <= iat || exp - iat > INVITE_MAX_SECONDS) return Option.none();
  const nowSeconds = options.now.getTime() / 1000;
  if (nowSeconds >= exp) return Option.none();
  if (Option.isSome(options.notBefore) && iat * 1000 < options.notBefore.value.getTime()) return Option.none();
  if (iat > nowSeconds + INVITE_CLOCK_SKEW_SECONDS) return Option.none();

  return Option.some({ origin: tokenOrigin.value, user: u, label: l, issuedAt: iat, expiresAt: exp });
};
