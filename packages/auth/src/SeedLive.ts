import type { PasswordHashConfig } from "@kernel/config/PasswordHashConfig";
import type { Db } from "@kernel/db/Db";
import { Layer } from "effect";
import { PasswordHasher } from "./primitives/PasswordHasher.js";
import { UsersRepo } from "./repo/UsersRepo.js";
import { UserSeeder } from "./service/UserSeeder.js";

/**
 * The bootstrap's way to seed users (story 73, REQ-127, REQ-460): `UserSeeder` over the users table and the hasher,
 * with no session secret, token codec or session store. Its `Db` is the caller's, so the inserts join the caller's
 * transaction.
 */
export const SeedLive: Layer.Layer<UserSeeder, never, Db | PasswordHashConfig> = UserSeeder.layer.pipe(
  Layer.provide(Layer.mergeAll(UsersRepo.layer, PasswordHasher.layer)),
);
