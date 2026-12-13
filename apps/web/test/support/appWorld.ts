/**
 * The whole web app on `TestHost` (story 66): the real `App` with its real Layers, under `Router.memory` (what
 * `BrowserRouter.layer` is in the browser), over a scripted server that stands in for the kernel's API behind
 * `ApiClient`. Nothing between the tree and the `HttpClient` is a test double. Every request is recorded.
 *
 * The server answers synchronously, so `TestHost.settle` sees each answer; the update stream is an event stream that
 * opens and stays quiet.
 */
import type { Role } from "@kernel/domain/vocabulary";
import { Effect, Layer } from "effect";
import { HttpClient, HttpClientError, type HttpClientRequest, HttpClientResponse } from "effect/http";
import { Router } from "effect/ui";
import { HtmlPlay } from "effect/ui/html/testing";
import { TestHost } from "effect/ui/testing";
import { App } from "../../src/App.js";
import { ApiClient } from "../../src/api/client.js";
import { AppRoute } from "../../src/routes.js";
import { sessionJson, UUID7 } from "../fixtures.js";
import { settingsLogJson } from "../settingsFixtures.js";
import { BASE, json } from "./fakeServer.js";
import { type QuestionState, questionRoute } from "./questionServer.js";

export const PASSWORD = "planted-password-0001";

export type Account = Readonly<{ name: string; role: Role }>;

/** The three seeded people of the walk. */
export const accounts: { readonly [R in Role]: Account } = {
  employee: { name: "ayse.demir", role: "employee" },
  finance: { name: "zeynep.arslan", role: "finance" },
  operator: { name: "mert.kaya", role: "operator" },
};

export type Mode = "live" | "simulation";

/** What the scripted server knows and how it misbehaves. Tests flip the fields between steps. */
export type ServerState = {
  /** Who the session cookie names, if anyone. */
  signedIn: Account | undefined;
  mode: Mode;
  anchorDate: string;
  workingDay: number;
  /** No response reaches the app for these requests (`METHOD /path`). */
  down: Set<string>;
  /** These requests are answered one second later, on the test clock. */
  slow: Set<string>;
  /** The server answers sign-out with a 500. */
  signOutFails: boolean;
  /** The open update streams; `dropStreams` ends each with an error, as a dropped connection does. */
  readonly streams: Array<ReadableStreamDefaultController<Uint8Array>>;
  /** Every request, as `METHOD /path`. */
  readonly requests: Array<string>;
  /** The bodies the server received for sign-in. */
  readonly signIns: Array<unknown>;
  /** The bodies the server received for an invite (story 105). */
  readonly invites: Array<unknown>;
  /** Every request's whole URL and headers, to show where a value travelled (story 105). */
  readonly sent: Array<{ readonly url: string; readonly headers: Readonly<Record<string, string>> }>;
  /** The invite tokens the server takes, and whom each signs in (story 105). */
  inviteTokens?: Readonly<Record<string, Account>> | undefined;
  /** Sign-ins are throttled (story 97): the 429's `Retry-After`, answered before any name is looked up. */
  throttled?: string | undefined;
  /** The question routes (story 70), when a test asks questions. */
  questions?: QuestionState | undefined;
  /** The rows of the `jobs` export, oldest first (story 107); none when left out. */
  jobRows?: Array<unknown> | undefined;
  /** The `trace` export of each job id the server knows (story 107); any other id is a 404. */
  traces?: Readonly<Record<string, unknown>> | undefined;
};

export const sessionOf = (state: ServerState, account: Account) => {
  // The daily question limit goes to the roles that may ask (story 70); finance gets none.
  const { questionsPerDay, ...common } = sessionJson;
  return {
    ...common,
    ...(account.role === "finance" ? {} : { questionsPerDay }),
    userId: UUID7,
    name: account.name,
    role: account.role,
    mode: state.mode,
    anchorDate: state.anchorDate,
    workingDay: state.workingDay,
  };
};

/** An event stream that opens and sends nothing until it is dropped. */
const quietStream = (state: ServerState) =>
  new Response(new ReadableStream<Uint8Array>({ start: (controller) => void state.streams.push(controller) }), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });

const bodyOf = (request: HttpClientRequest.HttpClientRequest): unknown =>
  request.body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(request.body.body)) : undefined;

const answer = (state: ServerState, request: HttpClientRequest.HttpClientRequest, route: string): Response => {
  switch (route) {
    case "GET /api/exports/session":
      return state.signedIn === undefined
        ? json(401, { _tag: "NoSession" })
        : json(200, sessionOf(state, state.signedIn));
    case "POST /api/auth/sign-in": {
      const body = bodyOf(request) as { name?: string; password?: string } | undefined;
      state.signIns.push(body);
      if (state.throttled !== undefined)
        return new Response(JSON.stringify({ _tag: "SignInThrottled" }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": state.throttled },
        });
      const account = Object.values(accounts).find((a) => a.name === body?.name);
      if (account === undefined || body?.password !== PASSWORD) return json(401, { _tag: "SignInRefused" });
      state.signedIn = account;
      return json(200, sessionOf(state, account));
    }
    case "POST /api/auth/invite": {
      const body = bodyOf(request) as { token?: string } | undefined;
      state.invites.push(body);
      const account = body?.token === undefined ? undefined : state.inviteTokens?.[body.token];
      if (account === undefined) return json(401, { _tag: "SignInRefused" });
      state.signedIn = account;
      return json(200, sessionOf(state, account));
    }
    case "POST /api/auth/sign-out":
      // The sign-out endpoint sits behind the session middleware: no session, a 401.
      if (state.signedIn === undefined) return json(401, { _tag: "NoSession" });
      if (state.signOutFails) return new Response("boom", { status: 500 });
      state.signedIn = undefined;
      return new Response(null, { status: 204 });
    case "GET /api/exports/updates":
      return state.signedIn === undefined ? json(401, { _tag: "NoSession" }) : quietStream(state);
    case "GET /api/exports/settings-log":
      return json(200, settingsLogJson());
    // Evals (story 55): nothing judged yet. The drill screen reads it too (story 56, REQ-568).
    case "GET /api/exports/evals":
      return json(200, { _tag: "evals", rows: [], promotions: [] });
    case "GET /api/exports/jobs":
      return json(200, { _tag: "jobs", rows: state.jobRows ?? [] });
    // No queue drawn yet (story 43).
    case "GET /api/exports/finance-queue":
      return json(200, { _tag: "financeQueue", rows: [], days: [], choices: [] });
    // Nothing metered yet (story 45).
    case "GET /api/exports/cost":
      return json(200, { _tag: "cost", rows: [], budgetStops: [], unreportedCalls: [] });
    case "GET /api/exports/energy":
      return json(200, { _tag: "energy", perDecision: [], humanMinutes: [], perQuestion: [], distillation: [] });
    // No drill has run yet (story 56).
    case "GET /api/exports/drill":
      return json(200, { _tag: "drill", rows: [] });
    // Memory with nothing in it yet (story 61).
    case "GET /api/exports/memory":
      return json(200, {
        _tag: "memory",
        precedents: [],
        capacity: [],
        versions: [],
        merges: [],
        pendingMerges: [],
        proposals: [],
        archive: [],
      });
    default: {
      if (!route.startsWith("GET /api/exports/trace/")) return json(404, {});
      const trace = state.traces?.[route.slice("GET /api/exports/trace/".length)];
      return trace === undefined ? json(404, { _tag: "NotVisible" }) : json(200, trace);
    }
  }
};

export const makeServer = (
  initial?: Partial<Omit<ServerState, "requests" | "signIns" | "invites" | "sent" | "streams">>,
) => {
  const state: ServerState = {
    signedIn: undefined,
    mode: "simulation",
    anchorDate: "2026-11-26",
    workingDay: 6,
    down: new Set(),
    slow: new Set(),
    signOutFails: false,
    ...initial,
    requests: [],
    signIns: [],
    invites: [],
    sent: [],
    streams: [],
  };
  const httpClient = Layer.succeed(HttpClient.HttpClient)(
    HttpClient.make((request, url) =>
      Effect.suspend(() => {
        const route = `${request.method} ${url.pathname}`;
        state.requests.push(route);
        state.sent.push({ url: url.href, headers: { ...request.headers } });
        if (state.down.has(route)) {
          return Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({ request, description: "no response" }),
            }),
          );
        }
        const own = state.questions === undefined ? undefined : questionRoute(state.questions, request, route);
        if (own === "down") {
          return Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({ request, description: "no response" }),
            }),
          );
        }
        const respond = Effect.sync(() => HttpClientResponse.fromWeb(request, own ?? answer(state, request, route)));
        return state.slow.has(route) ? Effect.andThen(Effect.sleep("1 second"), respond) : respond;
      }),
    ),
  );
  return { state, layer: ApiClient.layerHttpClient({ baseUrl: BASE }).pipe(Layer.provide(httpClient)) };
};

export type Server = ReturnType<typeof makeServer>;

/** Ends every open update stream with an error, as a dropped connection does. */
export const dropStreams = (state: ServerState): void => {
  for (const controller of state.streams.splice(0)) controller.error(new Error("dropped"));
};

/** Mounts the real `App` at `url`, as `src/index.ts` does, with the test's platform Layers, and runs `body`. */
export const runApp = <A, E>(
  server: Server,
  url: string,
  body: (
    play: HtmlPlay.HtmlPlay<unknown, unknown, never, unknown>,
    router: Router.Router,
  ) => Effect.Effect<A, E, TestHost.TestHost>,
) =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(App, Router.props(AppRoute));
    const router = yield* Router.Router;
    return yield* body(play as never, router);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(Router.memory({ routes: AppRoute, url }), server.layer).pipe(Layer.provideMerge(TestHost.layer())),
    ),
  );

/** The URL the Router shows. */
export const urlOf = (router: Router.Router): string => router.location().url;
