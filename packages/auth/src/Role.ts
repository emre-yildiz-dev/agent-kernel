import { type Option, Schema } from "effect";

/** The three roles (AD-17). The CHECK on `auth.users.role` holds the same list. */
export const Role = Schema.Literals(["employee", "finance", "operator"]);
export type Role = typeof Role.Type;

/** Who is calling. Read from the session only, never from a payload field (INV-17). */
export const Principal = Schema.Struct({
  userId: Schema.String,
  name: Schema.String,
  role: Role,
});
export type Principal = typeof Principal.Type;

const decodeRole = Schema.decodeUnknownOption(Role);

/** The role a stored text names, or none for a text that is not one of the three. */
export const roleOf = (text: string): Option.Option<Role> => decodeRole(text);
