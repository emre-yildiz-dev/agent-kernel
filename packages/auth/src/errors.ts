import { Schema } from "effect";

/**
 * The refusals of this package. Each is field-free: the caller learns that a request was refused and nothing about
 * why, so a wrong password and an unknown name look the same.
 */

/** Sign-in refused: unknown name or wrong password. */
export class SignInRefused extends Schema.TaggedError<SignInRefused>()("SignInRefused", {}) {}

/** A session token refused: forged, unknown, expired, signed out, or its user gone. */
export class SessionRefused extends Schema.TaggedError<SessionRefused>()("SessionRefused", {}) {}

/** A seeded password refused by the password policy (too short or too long). */
export class PasswordRefused extends Schema.TaggedError<PasswordRefused>()("PasswordRefused", {}) {}

/**
 * The defect every database failure of this package dies with (see `repo/store.ts`). It holds nothing: the raw
 * Drizzle error renders the statement and its bound parameters, which here are password and token hashes.
 */
export class AuthStoreFailed extends Schema.TaggedError<AuthStoreFailed>()("AuthStoreFailed", {}) {}
