import { PasswordHashConfig } from "@kernel/config/PasswordHashConfig";
import { Context, Effect, Layer, Semaphore } from "effect";
import { needsRehash } from "../policy/phc.js";

export interface PasswordHasherShape {
  readonly hash: (plaintext: string) => Effect.Effect<string>;
  readonly verify: (
    plaintext: string,
    stored: string,
  ) => Effect.Effect<{ readonly valid: boolean; readonly needsRehash: boolean }>;
  /**
   * One verify against a fixed hash. Sign-in runs it for an unknown name, so the answer takes as long as for a wrong
   * password and does not tell which names exist.
   */
  readonly dummyVerify: Effect.Effect<void>;
}

const makePasswordHasher = Effect.gen(function* () {
  const cfg = yield* PasswordHashConfig;

  /** Bun hashes argon2 off-thread on a small pool, so more concurrent hashes only cost memory. Bound them. */
  const permits = yield* Semaphore.make(cfg.hashConcurrency);

  /** Bun takes memoryCost and timeCost only. */
  const opts = {
    algorithm: "argon2id",
    memoryCost: cfg.argon2MemoryCost,
    timeCost: cfg.argon2TimeCost,
  } as const;

  const target = {
    memoryCost: cfg.argon2MemoryCost,
    timeCost: cfg.argon2TimeCost,
    parallelism: 1, // Bun always writes p=1; a higher target would rehash on every sign-in.
  };

  const hash = (plaintext: string) => permits.withPermits(1)(Effect.promise(() => Bun.password.hash(plaintext, opts)));

  /** A malformed stored hash verifies as false rather than dying: a corrupt row must not end the process. */
  const verify = (plaintext: string, stored: string) =>
    permits.withPermits(1)(
      Effect.tryPromise({
        try: () => Bun.password.verify(plaintext, stored),
        catch: () => "malformed",
      }).pipe(
        Effect.match({
          onFailure: () => ({ valid: false, needsRehash: false }),
          onSuccess: (valid) => ({ valid, needsRehash: valid && needsRehash(stored, target) }),
        }),
      ),
    );

  // Hashed once when the layer is built, not per request.
  const dummyHash = yield* Effect.promise(() => Bun.password.hash("dummy-password", opts));
  const dummyVerify = Effect.asVoid(verify("not-the-password", dummyHash));

  return { hash, verify, dummyVerify } as const;
});

/**
 * argon2id through `Bun.password`. **Requires:** `PasswordHashConfig`, never the session secret, so the bootstrap can
 * hash the seed passwords with `AUTH_SECRET` unset (story 73, REQ-460).
 */
export class PasswordHasher extends Context.Service<PasswordHasher, PasswordHasherShape>()("auth/PasswordHasher", {
  make: makePasswordHasher,
}) {
  static layer = Layer.effect(PasswordHasher, makePasswordHasher);
}
