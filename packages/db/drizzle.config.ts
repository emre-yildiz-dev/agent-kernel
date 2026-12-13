import { defineConfig } from "drizzle-kit";
import { Effect, Redacted } from "effect";
// Relative, not `@kernel/config/DbConfig`: drizzle-kit's loader ignores the repository's tsconfig path mappings.
import { DbConfig } from "../config/src/DbConfig.js";

// The URL comes from DbConfig, the only environment reader: DATABASE_URL, else the compose database
// (postgres://kernel:kernel@localhost:${KERNEL_PG_PORT:-25432}/kernel).
const url = Effect.runSync(
  Effect.map(DbConfig, (config) => Redacted.value(config.url)).pipe(Effect.provide(DbConfig.layer)),
);

export default defineConfig({
  // A glob, so a later story adds its schema file without editing this config.
  schema: "./src/schema/*.ts",
  out: "./drizzle",
  dialect: "postgresql",
  dbCredentials: { url },
});
