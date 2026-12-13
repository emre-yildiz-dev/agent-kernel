import { Context, Effect, Layer, Option } from "effect";
import { PasswordRefused } from "../errors.js";
import { checkPassword } from "../policy/password.js";
import { PasswordHasher } from "../primitives/PasswordHasher.js";
import type { Principal, Role } from "../Role.js";
import { UsersRepo } from "../repo/UsersRepo.js";

export interface UserSeederShape {
  /**
   * Adds a user with a role and a password, for the bootstrap to seed users. No HTTP path leads here. None when the
   * name is taken without regard to case. A password outside the policy fails `PasswordRefused` before any hashing.
   */
  readonly seedUser: (input: {
    readonly name: string;
    readonly role: Role;
    readonly password: string;
  }) => Effect.Effect<Option.Option<Principal>, PasswordRefused>;
}

const makeUserSeeder = Effect.gen(function* () {
  const users = yield* UsersRepo;
  const hasher = yield* PasswordHasher;

  const seedUser = Effect.fnUntraced(function* (input: {
    readonly name: string;
    readonly role: Role;
    readonly password: string;
  }) {
    if (checkPassword(input.password).length > 0) return yield* new PasswordRefused();
    const passwordHash = yield* hasher.hash(input.password);
    const inserted = yield* users.insert({ name: input.name, role: input.role, passwordHash });
    return Option.map(inserted, (user): Principal => ({ userId: user.id, name: user.name, role: user.role }));
  });

  return { seedUser } satisfies UserSeederShape;
});

/**
 * Seeds users (story 73): split out of `CredentialsService` so the bootstrap can seed with no session secret and no
 * session machinery. **Requires:** `UsersRepo`, `PasswordHasher`.
 */
export class UserSeeder extends Context.Service<UserSeeder, UserSeederShape>()("auth/UserSeeder", {
  make: makeUserSeeder,
}) {
  static layer = Layer.effect(UserSeeder, makeUserSeeder);
}
