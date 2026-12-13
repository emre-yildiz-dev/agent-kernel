/**
 * The roles annotation (story 18, AD-17): each endpoint names the roles that may call it. The `Session` middleware
 * (story 24) reads it from the endpoint's annotations and refuses any other role.
 */
import { Context } from "effect";
import type { Role } from "../vocabulary.js";

export class Roles extends Context.Service<Roles, ReadonlyArray<Role>>()("@kernel/domain/api/Roles") {}

export const everyRole: ReadonlyArray<Role> = ["employee", "finance", "operator"];
