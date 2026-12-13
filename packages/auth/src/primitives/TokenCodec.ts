import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { AuthConfig } from "@kernel/config/AuthConfig";
import { Context, Effect, Layer, Option, Redacted } from "effect";

export interface TokenCodecShape {
  /** A new token `v1.<random>.<hmac>` and the digest stored for it. */
  readonly generate: Effect.Effect<{ readonly token: string; readonly digest: string }>;
  /** The stored digest of a token whose signature holds, or none. */
  readonly parse: (token: string) => Option.Option<{ readonly digest: string }>;
  readonly digestOf: (random: string) => string;
}

/** Signing key id. Bump it when the derivation changes; tokens signed before then are refused. */
const KID = "v1";

const b64url = (b: Buffer) => b.toString("base64url");

const makeTokenCodec = Effect.gen(function* () {
  const cfg = yield* AuthConfig;
  const secret = Redacted.value(cfg.secret);

  /** A subkey for this one purpose, so no other use of the secret shares key material. */
  const sessionKey = createHmac("sha256", secret).update("auth:session-hmac:v1").digest();

  const sign = (kid: string, random: string) =>
    b64url(createHmac("sha256", sessionKey).update(`${kid}.${random}`).digest());

  /** Only this digest is stored, so a read of `auth.sessions` yields no usable token. */
  const digestOf = (random: string) => createHash("sha256").update(random).digest("hex");

  const generate = Effect.sync(() => {
    const random = b64url(randomBytes(32));
    return { token: `${KID}.${random}.${sign(KID, random)}`, digest: digestOf(random) };
  });

  const parse = (token: string): Option.Option<{ readonly digest: string }> => {
    const parts = token.split(".");
    if (parts.length !== 3) return Option.none();
    const [kid, random, sig] = parts;
    if (kid.length === 0 || random.length === 0 || sig.length === 0) return Option.none();
    if (kid !== KID) return Option.none();

    const expected = Buffer.from(sign(kid, random));
    const actual = Buffer.from(sig);
    // timingSafeEqual throws on unequal lengths: compare them first and refuse.
    if (expected.length !== actual.length) return Option.none();
    if (!timingSafeEqual(expected, actual)) return Option.none();

    return Option.some({ digest: digestOf(random) });
  };

  return { generate, parse, digestOf } as const;
});

/** Mints and checks signed session tokens. **Requires:** `AuthConfig`. */
export class TokenCodec extends Context.Service<TokenCodec, TokenCodecShape>()("auth/TokenCodec", {
  make: makeTokenCodec,
}) {
  static layer = Layer.effect(TokenCodec, makeTokenCodec);
}
