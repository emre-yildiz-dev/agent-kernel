import { Db } from "@kernel/db/Db";
import { authUsers } from "@kernel/db/schema/auth";
import { eq, sql } from "drizzle-orm";
import { Context, Effect, Layer, Option } from "effect";
import { AuthStoreFailed } from "../errors.js";
import { type Role, roleOf } from "../Role.js";
import { narrowStore } from "./store.js";

/** A user without its password hash. */
export interface UserRow {
  readonly id: string;
  readonly name: string;
  readonly role: Role;
  readonly createdAt: Date;
}

/** A user with its password hash. Only `CredentialsService` receives it, and only to verify a password. */
export interface UserCredential {
  readonly user: UserRow;
  readonly passwordHash: string;
}

export interface UsersRepoShape {
  /** The user whose name equals `name` without regard to case. */
  readonly findByName: (name: string) => Effect.Effect<Option.Option<UserCredential>>;
  readonly findById: (id: string) => Effect.Effect<Option.Option<UserRow>>;
  /** None when the name is taken (the unique index on `lower(name)`). */
  readonly insert: (input: {
    readonly name: string;
    readonly role: Role;
    readonly passwordHash: string;
  }) => Effect.Effect<Option.Option<UserRow>>;
  readonly updatePasswordHash: (id: string, passwordHash: string) => Effect.Effect<void>;
}

const userColumns = {
  id: authUsers.id,
  name: authUsers.name,
  role: authUsers.role,
  createdAt: authUsers.createdAt,
} as const;

/**
 * A stored role outside the three dies field-free. The CHECK on `auth.users.role` makes it unreachable; if it is
 * reached anyway, the row is not trusted with any role.
 */
const toUser = (row: { id: string; name: string; role: string; createdAt: Date }): Effect.Effect<UserRow> =>
  Option.match(roleOf(row.role), {
    onNone: () => Effect.die(new AuthStoreFailed()),
    onSome: (role) => Effect.succeed({ id: row.id, name: row.name, role, createdAt: row.createdAt }),
  });

const first = <A>(rows: ReadonlyArray<A>): Option.Option<A> => (rows.length > 0 ? Option.some(rows[0]) : Option.none());

const makeUsersRepo = Effect.gen(function* () {
  const db = yield* Db;

  // Both sides are lowered by PostgreSQL under one collation, matching the unique index on lower(name).
  const findByName = Effect.fnUntraced(function* (name: string) {
    const rows = yield* narrowStore(
      db
        .select({ ...userColumns, passwordHash: authUsers.passwordHash })
        .from(authUsers)
        .where(eq(sql`lower(${authUsers.name})`, sql`lower(${name})`)),
    );
    const row = first(rows);
    if (Option.isNone(row)) return Option.none<UserCredential>();
    const user = yield* toUser(row.value);
    return Option.some<UserCredential>({ user, passwordHash: row.value.passwordHash });
  });

  const findById = Effect.fnUntraced(function* (id: string) {
    const rows = yield* narrowStore(db.select(userColumns).from(authUsers).where(eq(authUsers.id, id)));
    const row = first(rows);
    if (Option.isNone(row)) return Option.none<UserRow>();
    return Option.some(yield* toUser(row.value));
  });

  const insert = Effect.fnUntraced(function* (input: {
    readonly name: string;
    readonly role: Role;
    readonly passwordHash: string;
  }) {
    const rows = yield* narrowStore(
      db
        .insert(authUsers)
        .values({ id: Bun.randomUUIDv7(), name: input.name, role: input.role, passwordHash: input.passwordHash })
        .onConflictDoNothing()
        .returning(userColumns),
    );
    const row = first(rows);
    if (Option.isNone(row)) return Option.none<UserRow>();
    return Option.some(yield* toUser(row.value));
  });

  const updatePasswordHash = (id: string, passwordHash: string) =>
    narrowStore(db.update(authUsers).set({ passwordHash }).where(eq(authUsers.id, id))).pipe(Effect.asVoid);

  return { findByName, findById, insert, updatePasswordHash } satisfies UsersRepoShape;
});

/** Row access to `auth.users`. **Requires:** `Db`. */
export class UsersRepo extends Context.Service<UsersRepo, UsersRepoShape>()("auth/UsersRepo", {
  make: makeUsersRepo,
}) {
  static layer = Layer.effect(UsersRepo, makeUsersRepo);
}
