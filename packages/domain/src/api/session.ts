/**
 * The session (story 18, AD-17): the principal comes from the session, never from a payload. `Session` is declared
 * here and implemented by story 24: it reads the session cookie, provides `CurrentPrincipal`, and refuses a role the
 * endpoint's `Roles` annotation does not name.
 */
import { Context, Schema } from "effect";
import { HttpApiMiddleware } from "effect/http-api";
import { UserId } from "../ids.js";
import { Role } from "../vocabulary.js";
import { NoSession, RoleRefused } from "./errors.js";

export const Principal = Schema.Struct({ userId: UserId, role: Role });
export type Principal = typeof Principal.Type;

export class CurrentPrincipal extends Context.Service<CurrentPrincipal, Principal>()(
  "@kernel/domain/api/CurrentPrincipal",
) {}

/** No `security` option: story 24 reads the cookie itself. */
export class Session extends HttpApiMiddleware.Service<Session, { provides: CurrentPrincipal }>()(
  "@kernel/domain/api/Session",
  { error: [NoSession, RoleRefused] },
) {}
