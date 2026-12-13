import { PasswordHashConfig } from "@kernel/config/PasswordHashConfig";
import { Layer } from "effect";
import { AuthService } from "./AuthService.js";
import { PasswordHasher } from "./primitives/PasswordHasher.js";
import { TokenCodec } from "./primitives/TokenCodec.js";
import { SessionsRepo } from "./repo/SessionsRepo.js";
import { UsersRepo } from "./repo/UsersRepo.js";
import { CredentialsService } from "./service/CredentialsService.js";
import { SessionManager } from "./service/SessionManager.js";
import { UserSeeder } from "./service/UserSeeder.js";

/** The hasher reads its settings out of `AuthConfig` here; the bootstrap builds it from `PasswordHashConfig.layer`. */
const PrimitivesLive = Layer.mergeAll(
  PasswordHasher.layer.pipe(Layer.provide(PasswordHashConfig.fromAuthConfig)),
  TokenCodec.layer,
);

const ReposLive = Layer.mergeAll(UsersRepo.layer, SessionsRepo.layer);

const SessionManagerLive = SessionManager.layer.pipe(Layer.provide(Layer.mergeAll(ReposLive, PrimitivesLive)));

const UserSeederLive = UserSeeder.layer.pipe(Layer.provide(Layer.mergeAll(ReposLive, PrimitivesLive)));

const CredentialsLive = CredentialsService.layer.pipe(
  Layer.provide(Layer.mergeAll(ReposLive, PrimitivesLive, SessionManagerLive, UserSeederLive)),
);

/**
 * `Layer.provide`, not `provideMerge`: repositories, primitives and inner services stay out of the output, so
 * `AuthService` is all a consumer sees. Its type is exactly `Layer<AuthService, never, Db | AuthConfig>`, asserted
 * in `test/AuthLive.integration.test.ts`. Layers are memoized by identity, so each inner layer is built once.
 */
export const AuthLive = AuthService.layer.pipe(Layer.provide(Layer.mergeAll(CredentialsLive, SessionManagerLive)));
