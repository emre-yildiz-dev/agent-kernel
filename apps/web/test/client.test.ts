import { NoSession } from "@kernel/domain/api/errors";
import { Effect, Redacted } from "effect";
import { FetchHttpClient } from "effect/http";
import { describe, expect, it } from "vitest";
import { ApiClient } from "../src/api/client.js";
import { Failure } from "../src/api/failure.js";
import { FetchSession, Session, SessionMessage, SignIn, SignOut, sessionAfter } from "../src/session.js";
import { Refusal, SendJob, UploadMessage } from "../src/ui/imageUpload.js";
import { energyJson, sessionExport, sessionJson } from "./fixtures.js";
import { fakeServer, json } from "./support/fakeServer.js";

describe("ApiClient over ReceiptApi (REQ-237)", () => {
  it("reads an export by the API's own path and decodes it with the domain's Schema", async () => {
    const server = fakeServer(() => json(200, energyJson));
    const energy = await Effect.runPromise(
      ApiClient.use((client) => client.recordExport.energy({ query: {} })).pipe(Effect.provide(server.layer)),
    );
    expect(energy.perDecision[1]?.decisions).toEqual({ value: 7290, label: "counted" });
    expect(server.seen.map(({ method, path }) => `${method} ${path}`)).toEqual(["GET /api/exports/energy"]);
  });

  it("fails with the middleware's NoSession on a 401", async () => {
    const server = fakeServer(() => json(401, { _tag: "NoSession" }));
    const result = await Effect.runPromise(
      ApiClient.use((client) => client.recordExport.session()).pipe(Effect.provide(server.layer), Effect.result),
    );
    expect(result._tag === "Failure" && result.failure instanceof NoSession).toBe(true);
  });

  it("in the browser, sends to the page's origin with the session cookie", async () => {
    const calls: Array<{ url: string; credentials: RequestCredentials | undefined }> = [];
    const stub = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: input.toString(), credentials: init?.credentials });
      return json(200, sessionJson);
    }) as typeof globalThis.fetch;
    await Effect.runPromise(
      ApiClient.use((client) => client.recordExport.session()).pipe(
        Effect.provide(ApiClient.layer),
        Effect.provideService(FetchHttpClient.Fetch, stub),
      ),
    );
    expect(calls).toEqual([{ url: `${window.location.origin}/api/exports/session`, credentials: "include" }]);
  });
});

describe("the session Commands", () => {
  const run = <A>(answer: Parameters<typeof fakeServer>[0], effect: Effect.Effect<A, never, ApiClient>) => {
    const server = fakeServer(answer);
    return Effect.runPromise(effect.pipe(Effect.provide(server.layer))).then((value) => ({ value, server }));
  };

  it("FetchSession reads the session export", async () => {
    const { value, server } = await run(
      () => json(200, sessionJson),
      FetchSession.make().effect.pipe(Effect.provide(FetchSession.layer)),
    );
    expect(value).toEqual(SessionMessage.SucceededFetchSession({ session: sessionExport }));
    expect(server.seen[0]?.path).toBe("/api/exports/session");
    expect(sessionAfter(Session.Loading(), value)).toEqual(Session.Authenticated({ session: sessionExport }));
  });

  it("FetchSession: a 401 is anonymous, not a failure", async () => {
    const { value } = await run(
      () => json(401, { _tag: "NoSession" }),
      FetchSession.make().effect.pipe(Effect.provide(FetchSession.layer)),
    );
    expect(value).toEqual(SessionMessage.FailedFetchSession({ reason: "anonymous" }));
    expect(sessionAfter(Session.Loading(), value)).toEqual(Session.Anonymous());
  });

  it("FetchSession: a 500 is a collapsed failure, and the server is unreachable", async () => {
    const { value } = await run(
      () => new Response("boom", { status: 500 }),
      FetchSession.make().effect.pipe(Effect.provide(FetchSession.layer)),
    );
    expect(value).toEqual(SessionMessage.FailedFetchSession({ reason: Failure.Unexpected() }));
    expect(sessionAfter(Session.Loading(), value)._tag).toBe("Unreachable");
  });

  it("FetchSession: a defect under the client is a collapsed failure, never a crash", async () => {
    const { value } = await run(
      () => Promise.reject(new TypeError("network down")),
      FetchSession.make().effect.pipe(Effect.provide(FetchSession.layer)),
    );
    expect(value).toEqual(SessionMessage.FailedFetchSession({ reason: Failure.Unexpected() }));
  });

  it("SignIn posts the name and password and is refused on a 401", async () => {
    const ok = await run(
      () => json(200, sessionJson),
      SignIn.make({ name: "ayse", password: Redacted.make("secret") }).effect.pipe(Effect.provide(SignIn.layer)),
    );
    expect(ok.value).toEqual(SessionMessage.SucceededSignIn({ session: sessionExport }));
    expect(ok.server.seen[0]?.method).toBe("POST");
    expect(ok.server.seen[0]?.path).toBe("/api/auth/sign-in");
    const body = ok.server.seen[0]?.body;
    expect(body?._tag === "Uint8Array" && JSON.parse(new TextDecoder().decode(body.body))).toEqual({
      name: "ayse",
      password: "secret",
    });

    const refused = await run(
      () => json(401, { _tag: "SignInRefused" }),
      SignIn.make({ name: "ayse", password: Redacted.make("wrong") }).effect.pipe(Effect.provide(SignIn.layer)),
    );
    expect(refused.value).toEqual(SessionMessage.FailedSignIn({ reason: "refused" }));
  });

  it("SignOut: only the server's answer signs out; a failure keeps the person signed in", async () => {
    const signedIn = Session.Authenticated({ session: sessionExport });
    const ok = await run(
      () => new Response(null, { status: 204 }),
      SignOut.make().effect.pipe(Effect.provide(SignOut.layer)),
    );
    expect(ok.value).toEqual(SessionMessage.CompletedSignOut());
    expect(ok.server.seen[0]?.path).toBe("/api/auth/sign-out");
    expect(sessionAfter(signedIn, ok.value)).toEqual(Session.Anonymous());

    const failed = await run(
      () => new Response("boom", { status: 500 }),
      SignOut.make().effect.pipe(Effect.provide(SignOut.layer)),
    );
    expect(failed.value).toEqual(SessionMessage.FailedSignOut({ failure: Failure.Unexpected() }));
    expect(sessionAfter(signedIn, failed.value)).toEqual(signedIn);

    const died = await run(
      () => Promise.reject(new TypeError("down")),
      SignOut.make().effect.pipe(Effect.provide(SignOut.layer)),
    );
    expect(died.value).toEqual(SessionMessage.FailedSignOut({ failure: Failure.Unexpected() }));
    expect(sessionAfter(signedIn, died.value)).toEqual(signedIn);
  });

  it("no response at all is Offline: the session and the upload both say so", async () => {
    const down = (async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof globalThis.fetch;
    const offline = <A>(effect: Effect.Effect<A, never, ApiClient>) =>
      Effect.runPromise(
        effect.pipe(Effect.provide(ApiClient.layer), Effect.provideService(FetchHttpClient.Fetch, down)),
      );
    expect(await offline(FetchSession.make().effect.pipe(Effect.provide(FetchSession.layer)))).toEqual(
      SessionMessage.FailedFetchSession({ reason: Failure.Offline() }),
    );
    expect(await offline(SignOut.make().effect.pipe(Effect.provide(SignOut.layer)))).toEqual(
      SessionMessage.FailedSignOut({ failure: Failure.Offline() }),
    );
    const photo = new Blob([new Uint8Array(8)], { type: "image/jpeg" });
    expect(
      await offline(
        SendJob.make({ name: "IMG_1.jpg", photo, type: "image/jpeg" }).effect.pipe(Effect.provide(SendJob.layer)),
      ),
    ).toEqual(UploadMessage.FailedSendJob({ refusal: Refusal.NotSent({ failure: Failure.Offline() }) }));
  });
});
