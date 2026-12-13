import { existsSync } from "node:fs";
import { resolve } from "node:path";
import tsconfigPaths from "vite-tsconfig-paths";
import { defineConfig } from "vitest/config";

const root = resolve(import.meta.dirname);

// The integration project's set-up: it hands the server's URL (DATABASE_URL, else the compose database) to the tests.
const globalSetup = resolve(root, "packages/test-utils/src/globalSetup.ts");

// Inherited by every project below: vendored sources and installed packages are never collected.
const excludeEverywhere = ["**/node_modules/**", "repos/**"];

export default defineConfig({
  plugins: [tsconfigPaths({ root, projects: ["tsconfig.base.json"] })],
  test: {
    // Worker threads, not forked processes: the dev shell has no Node, so vitest runs on Bun, and Bun cannot start
    // vitest's forks pool (`child.channel.unref` is missing).
    pool: "threads",
    exclude: excludeEverywhere,
    projects: [
      {
        test: {
          name: "unit",
          // Emulated and loaded Linux runs pass the same tests slower than 5 s; a real hang is still caught at 30 s.
          testTimeout: 30_000,
          include: ["packages/*/test/**/*.test.ts", "apps/*/test/**/*.test.ts", "scripts/test/**/*.test.ts"],
          exclude: ["**/*.integration.test.ts", "**/*.bun.test.ts", "apps/web/**"],
        },
      },
      {
        test: {
          name: "integration",
          // Many test runs share one loaded machine: a heavy integration test can pass slower than 5 s; a hang is still caught at 30 s.
          testTimeout: 30_000,
          include: ["packages/*/test/**/*.integration.test.ts", "apps/*/test/**/*.integration.test.ts"],
          exclude: ["apps/web/**"],
          passWithNoTests: true,
          ...(existsSync(globalSetup) ? { globalSetup: [globalSetup] } : {}),
        },
      },
      {
        test: {
          name: "web",
          // Emulated and loaded Linux runs pass the same tests slower than 5 s; a real hang is still caught at 30 s.
          testTimeout: 30_000,
          include: ["apps/web/test/**/*.test.ts"],
          exclude: ["**/*.bun.test.ts"],
          environment: "happy-dom",
          passWithNoTests: true,
        },
      },
    ],
  },
});
