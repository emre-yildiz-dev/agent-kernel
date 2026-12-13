/**
 * The typed client of the kernel's API (story 31, REQ-237, AD-20, AD-23 rule 4). Derived from `ReceiptApi`, the one
 * API value the server serves: every path, method, status and Schema comes from there, and nothing here restates one.
 *
 * This is the only file of `apps/web/src` that reaches the network. Every server call of the app goes through
 * `ApiClient`, from a Command or a query body that captures it. The update stream is a server-sent event stream read
 * through the same client; no WebSocket is opened (AD-20).
 *
 * `credentials: "include"`: the session cookie is `httpOnly`, and without it every request is anonymous. The origin is
 * read when `layer` is built, not when this module is imported, so tests import it without a browser.
 */
import { ReceiptApi } from "@kernel/receipts/api";
import { Context, Effect, Layer } from "effect";
import { FetchHttpClient, type HttpClient } from "effect/http";
import { HttpApiClient } from "effect/http-api";

/** The client of every group and endpoint of `ReceiptApi`. */
export type ReceiptClient = HttpApiClient.ForApi<typeof ReceiptApi>;

export class ApiClient extends Context.Service<ApiClient, ReceiptClient>()("@kernel/web/api/ApiClient") {
  /**
   * The client over any `HttpClient`: a test provides a fake one. `baseUrl` is prefixed to every path, which already
   * starts with the API's own prefix.
   */
  static readonly layerHttpClient = (options?: {
    readonly baseUrl?: string | undefined;
  }): Layer.Layer<ApiClient, never, HttpClient.HttpClient> =>
    Layer.effect(ApiClient, HttpApiClient.make(ReceiptApi, { baseUrl: options?.baseUrl }));

  /** The browser's client: `fetch` with the session cookie, against the page's own origin. */
  static readonly layer: Layer.Layer<ApiClient> = Layer.unwrap(
    Effect.sync(() => ApiClient.layerHttpClient({ baseUrl: window.location.origin })),
  ).pipe(
    Layer.provide(
      FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { credentials: "include" }))),
    ),
  );
}
