/**
 * argon2id PHC string parsing and the rehash decision.
 *
 * `Bun.password` exposes only { hash, hashSync, verify, verifySync } — there is
 * no needsRehash — so parameter upgrades require parsing the stored string.
 * `Bun.password.verify` reads parameters from the stored hash, so old hashes
 * keep verifying; this module only decides when to re-hash after a successful
 * sign-in.
 *
 * Format emitted by Bun:
 *   $argon2id$v=19$m=65536,t=3,p=1$<salt-base64>$<hash-base64>
 *
 * Pure: no I/O, no clock, no randomness.
 */

const ALGORITHMS = ["argon2id", "argon2i", "argon2d"] as const;

export type Argon2Algorithm = (typeof ALGORITHMS)[number];

export interface Argon2Params {
  readonly algorithm: Argon2Algorithm;
  readonly version: number;
  readonly memoryCost: number;
  readonly timeCost: number;
  readonly parallelism: number;
}

export interface Argon2Target {
  readonly memoryCost: number;
  readonly timeCost: number;
  readonly parallelism: number;
}

const isAlgorithm = (value: string): value is Argon2Algorithm => (ALGORITHMS as ReadonlyArray<string>).includes(value);

/** Parses a positive integer, rejecting empty strings, signs, and non-digits. */
const positiveInt = (value: string | undefined): number | null => {
  if (value === undefined || !/^\d+$/.test(value)) return null;
  const n = Number.parseInt(value, 10);
  return n > 0 ? n : null;
};

/**
 * Parses a PHC-format argon2 hash. Returns null for anything unrecognised —
 * a different algorithm, a malformed string, or missing parameters.
 */
export const parsePhc = (encoded: string): Argon2Params | null => {
  // Leading "$" produces an empty first segment: ["", alg, v, params, salt, hash]
  const parts = encoded.split("$");
  if (parts.length !== 6 || parts[0] !== "") return null;

  const [, algorithm, versionSegment, paramSegment, salt, hash] = parts;
  if (!isAlgorithm(algorithm)) return null;
  if (salt.length === 0 || hash.length === 0) return null;

  if (!versionSegment.startsWith("v=")) return null;
  const version = positiveInt(versionSegment.slice(2));
  if (version === null) return null;

  const params = new Map<string, string>();
  for (const pair of paramSegment.split(",")) {
    const eq = pair.indexOf("=");
    if (eq <= 0) return null;
    params.set(pair.slice(0, eq), pair.slice(eq + 1));
  }

  const memoryCost = positiveInt(params.get("m"));
  const timeCost = positiveInt(params.get("t"));
  const parallelism = positiveInt(params.get("p"));
  if (memoryCost === null || timeCost === null || parallelism === null) return null;

  return { algorithm, version, memoryCost, timeCost, parallelism };
};

/**
 * True when a stored hash should be replaced after a successful verify.
 *
 * Deliberately conservative in two directions:
 *  - An unparseable hash returns true, so legacy or corrupt formats are
 *    upgraded on the next sign-in rather than persisting indefinitely.
 *  - Parameters *above* the target return false, so lowering configuration
 *    never rewrites a stronger hash into a weaker one.
 */
export const needsRehash = (encoded: string, target: Argon2Target): boolean => {
  const params = parsePhc(encoded);
  if (params === null) return true;
  if (params.algorithm !== "argon2id") return true;
  return (
    params.memoryCost < target.memoryCost ||
    params.timeCost < target.timeCost ||
    params.parallelism < target.parallelism
  );
};
