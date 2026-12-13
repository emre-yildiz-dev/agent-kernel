/** Password policy. Pure: no I/O, no clock, no randomness. */

export interface PasswordPolicy {
  readonly minLength: number;
  readonly maxLength: number;
}

export type PasswordViolation = "too_short" | "too_long";

/**
 * `maxLength` bounds the work one password costs: argon2id hashes input of any length. Check it before hashing.
 */
export const DEFAULT_PASSWORD_POLICY: PasswordPolicy = {
  minLength: 12,
  maxLength: 1024,
};

export const checkPassword = (
  password: string,
  policy: PasswordPolicy = DEFAULT_PASSWORD_POLICY,
): ReadonlyArray<PasswordViolation> => {
  if (password.length < policy.minLength) return ["too_short"];
  if (password.length > policy.maxLength) return ["too_long"];
  return [];
};
