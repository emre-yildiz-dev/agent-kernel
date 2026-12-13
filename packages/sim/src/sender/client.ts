/**
 * The simulation's client of the server (story 72, REQ-157, INV-3, INV-17): the typed client derived from `ReceiptApi`,
 * the one API value the server serves, over whatever `HttpClient` the caller provides (the CLI gives
 * `FetchHttpClient`). The simulation reaches the kernel through these endpoints only, as any other client does.
 *
 * One signed-in client per seed user: each has its own cookie ref (`HttpClient.withCookiesRef`), so the session
 * cookie the sign-in sets (`httpOnly`; Bun's `fetch` keeps no jar) goes with that user's later calls only. The
 * principal is the server's: the client never names a user in a payload.
 */
import type { SessionExport } from "@kernel/domain/messages/out/exports/session";
import { ReceiptApi } from "@kernel/receipts/api";
import { Effect, Redacted, Ref, Schema } from "effect";
import { type Cookies, HttpClient } from "effect/http";
import { HttpApiClient } from "effect/http-api";

/** The client of every group and endpoint of `ReceiptApi`. */
export type SimClient = HttpApiClient.ForApi<typeof ReceiptApi>;

/** The sign-in was refused, or the server did not answer it. Field-free: the cause can hold the URL. */
export class SignInFailed extends Schema.TaggedError<SignInFailed>()("SignInFailed", {}) {}

/** A signed-in user: the client that carries their session, and the session export the sign-in answered. */
export interface SignedIn {
  readonly client: SimClient;
  readonly session: SessionExport;
}

/** A typed client against `baseUrl` with its own cookie ref, signed in as `name`. **Requires:** `HttpClient`. */
export const signedIn = (
  baseUrl: string,
  name: string,
  password: Redacted.Redacted<string>,
): Effect.Effect<SignedIn, SignInFailed, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const cookies = yield* Ref.make<ReadonlyArray<Cookies.Cookie>>([]);
    const client = yield* HttpApiClient.make(ReceiptApi, {
      baseUrl,
      transformClient: HttpClient.withCookiesRef(cookies),
    });
    const session = yield* client.auth
      .signIn({ payload: { name, password: Redacted.value(password) } })
      .pipe(Effect.mapError(() => new SignInFailed()));
    return { client, session };
  });
