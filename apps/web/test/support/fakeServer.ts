/**
 * A fake of the kernel's HTTP API for web tests: the platform's `HttpClient` swapped, so `ApiClient` and every
 * Command run the code they ship with. Each request is recorded; each answer comes from `answer`.
 */
import { type Duration, Effect, Layer } from "effect";
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/http";
import { ApiClient } from "../../src/api/client.js";

export const BASE = "http://kernel.test";

export type Seen = Readonly<{
  method: string;
  path: string;
  /** The query string, `?` included, or `""`. */
  search: string;
  body: HttpClientRequest.HttpClientRequest["body"];
}>;

/** What the fake answers a request with: a web `Response`, or a promise of one. */
export type Answer = (seen: Seen) => Response | Promise<Response>;

export const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** An `ApiClient` over a fake `HttpClient`, and the list of what it was asked. `delay` waits on the clock first. */
export const fakeServer = (answer: Answer, options?: { readonly delay?: Duration.Input }) => {
  const seen: Array<Seen> = [];
  const httpClient = Layer.succeed(HttpClient.HttpClient)(
    HttpClient.make((request, url) =>
      Effect.sleep(options?.delay ?? 0).pipe(
        Effect.andThen(
          Effect.promise(async () => {
            const entry = { method: request.method, path: url.pathname, search: url.search, body: request.body };
            seen.push(entry);
            return HttpClientResponse.fromWeb(request, await answer(entry));
          }),
        ),
      ),
    ),
  );
  return { seen, layer: ApiClient.layerHttpClient({ baseUrl: BASE }).pipe(Layer.provide(httpClient)) };
};
