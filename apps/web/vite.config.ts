/**
 * The web app's Vite config (story 66). `vite build` is the flake's `web` package; `just web` is the dev server.
 *
 * In development the page and the API share one origin: the dev server forwards every path of the API's prefix to
 * the server of `just dev`, on `PORT` (default 3000, as the server's own `ServerConfig`). The session cookie is
 * `httpOnly` and same-site, so the app never names another origin. The update stream is a server-sent event stream:
 * the proxy passes its chunks on as they come and never compresses or buffers them.
 *
 * `PORT` is read through Effect's `Config`, as `packages/config` reads it for the server.
 */
import { Config, ConfigProvider, Effect } from "effect";
import { defineConfig } from "vite";

const serverPort = Effect.runSync(Config.Port("PORT").pipe(Config.withDefault(3000)).parse(ConfigProvider.fromEnv()));

export default defineConfig(({ command }) => ({
  // The dev server resolves `@kernel/*` by the workspace's tsconfig paths, as the type check and the tests do. The
  // build bundles these imports without `tsconfigPaths` (observed); turned on for the build, it made `vite build` hang
  // in the nix sandbox.
  resolve: { tsconfigPaths: command === "serve" },
  server: {
    proxy: {
      "/api": {
        target: `http://127.0.0.1:${serverPort}`,
        configure: (proxy) => {
          // An event stream is never buffered: each event reaches the page as the server writes it.
          proxy.on("proxyRes", (response) => {
            if (String(response.headers["content-type"] ?? "").startsWith("text/event-stream")) {
              response.headers["cache-control"] = "no-cache";
              response.headers["x-accel-buffering"] = "no";
            }
          });
        },
      },
    },
  },
}));
