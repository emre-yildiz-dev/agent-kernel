/**
 * Errors of the API's session (story 18, AD-18): field-free, each with its HTTP status.
 */
import { Schema } from "effect";

/** No valid session cookie. */
export class NoSession extends Schema.TaggedError<NoSession>()("NoSession", {}, { httpApiStatus: 401 }) {}

/** The principal's role is not one the endpoint names. */
export class RoleRefused extends Schema.TaggedError<RoleRefused>()("RoleRefused", {}, { httpApiStatus: 403 }) {}

/** The name and password do not match a user. */
export class SignInRefused extends Schema.TaggedError<SignInRefused>()("SignInRefused", {}, { httpApiStatus: 401 }) {}

/** Too many failed sign-ins from one client address, for one name or in all (story 96); sent with `Retry-After`. */
export class SignInThrottled extends Schema.TaggedError<SignInThrottled>()(
  "SignInThrottled",
  {},
  { httpApiStatus: 429 },
) {}
