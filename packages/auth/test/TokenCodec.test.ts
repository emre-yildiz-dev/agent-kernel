import { TokenCodec } from "@kernel/auth/primitives/TokenCodec";
import { AuthConfig } from "@kernel/config/AuthConfig";
import { Effect, Layer, Option, Redacted } from "effect";
import { describe, expect, it } from "vitest";
import { testAuthConfig } from "./helpers.js";

const SECRET_A = "a".repeat(32);
const SECRET_B = "b".repeat(32);

const run = <A>(eff: Effect.Effect<A, never, TokenCodec>, secret = SECRET_A) =>
  Effect.runPromise(
    eff.pipe(
      Effect.provide(
        TokenCodec.layer.pipe(
          Layer.provide(Layer.succeed(AuthConfig, testAuthConfig({ secret: Redacted.make(secret) }))),
        ),
      ),
    ),
  );

describe("TokenCodec", () => {
  it("round-trips a generated token", async () => {
    const r = await run(
      Effect.flatMap(TokenCodec, (c) => Effect.map(c.generate, (g) => ({ g, parsed: c.parse(g.token) }))),
    );
    expect(Option.getOrThrow(r.parsed).digest).toBe(r.g.digest);
  });

  it("has the shape v1.<random>.<hmac>", async () => {
    const g = await run(Effect.flatMap(TokenCodec, (c) => c.generate));
    expect(g.token).toMatch(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  });

  it("generates a distinct token per call", async () => {
    const [a, b] = await run(Effect.flatMap(TokenCodec, (c) => Effect.all([c.generate, c.generate])));
    expect(a.token).not.toBe(b.token);
    expect(a.digest).not.toBe(b.digest);
  });

  it("never puts the token in the digest", async () => {
    const g = await run(Effect.flatMap(TokenCodec, (c) => c.generate));
    expect(g.token).not.toContain(g.digest);
    expect(g.digest).not.toContain(g.token.split(".")[1]);
    expect(g.digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("refuses a tampered signature", async () => {
    const r = await run(
      Effect.flatMap(TokenCodec, (c) =>
        Effect.map(c.generate, (g) => {
          const [kid, random] = g.token.split(".");
          return c.parse(`${kid}.${random}.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`);
        }),
      ),
    );
    expect(Option.isNone(r)).toBe(true);
  });

  it("refuses a tampered random part with the original signature", async () => {
    const r = await run(
      Effect.flatMap(TokenCodec, (c) =>
        Effect.map(c.generate, (g) => {
          const [kid, , sig] = g.token.split(".");
          return c.parse(`${kid}.tamperedtamperedtamperedtampered.${sig}`);
        }),
      ),
    );
    expect(Option.isNone(r)).toBe(true);
  });

  it("refuses every token with one changed character", async () => {
    const r = await run(
      Effect.flatMap(TokenCodec, (c) =>
        Effect.map(c.generate, (g) =>
          [...g.token].map((ch, i) => {
            const swapped = ch === "A" ? "B" : "A";
            return c.parse(`${g.token.slice(0, i)}${swapped}${g.token.slice(i + 1)}`);
          }),
        ),
      ),
    );
    expect(r.every(Option.isNone)).toBe(true);
  });

  it("refuses a truncated signature without throwing (timingSafeEqual throws on a length mismatch)", async () => {
    const r = await run(
      Effect.flatMap(TokenCodec, (c) =>
        Effect.map(c.generate, (g) => {
          const [kid, random, sig] = g.token.split(".");
          return c.parse(`${kid}.${random}.${sig.slice(0, 5)}`);
        }),
      ),
    );
    expect(Option.isNone(r)).toBe(true);
  });

  it("refuses a token signed with a different secret", async () => {
    const generated = await run(
      Effect.flatMap(TokenCodec, (c) => c.generate),
      SECRET_A,
    );
    const parsed = await run(
      Effect.map(TokenCodec, (c) => c.parse(generated.token)),
      SECRET_B,
    );
    expect(Option.isNone(parsed)).toBe(true);
  });

  it("refuses an unknown key id", async () => {
    const r = await run(
      Effect.flatMap(TokenCodec, (c) => Effect.map(c.generate, (g) => c.parse(g.token.replace(/^v1\./, "v2.")))),
    );
    expect(Option.isNone(r)).toBe(true);
  });

  it.each([
    ["empty string", ""],
    ["no separators", "justonesegment"],
    ["two segments", "kid.token"],
    ["four segments", "a.b.c.d"],
    ["empty random segment", "v1..sig"],
    ["empty signature segment", "v1.token."],
  ])("refuses a malformed token: %s", async (_label, value) => {
    const r = await run(Effect.map(TokenCodec, (c) => c.parse(value)));
    expect(Option.isNone(r)).toBe(true);
  });

  it("digestOf matches the digest from generate", async () => {
    const r = await run(
      Effect.flatMap(TokenCodec, (c) => Effect.map(c.generate, (g) => ({ g, d: c.digestOf(g.token.split(".")[1]) }))),
    );
    expect(r.d).toBe(r.g.digest);
  });
});
