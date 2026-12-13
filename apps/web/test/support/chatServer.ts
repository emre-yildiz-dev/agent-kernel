/**
 * A scripted kernel API for the chat's tests (story 32): the employee's `jobs` export, the `Job` endpoint and the
 * stored images, behind the real `ApiClient`. A sent job joins the export as an open row, as the Inbox records it.
 * Every request is recorded. The server answers synchronously, so `TestHost.settle` sees each answer; a route in
 * `slow` answers one second later on the test clock.
 */
import { Effect, Layer } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ApiClient } from "../../src/api/client.js";
import { BASE, json } from "./fakeServer.js";

export const IMAGE_A = "a".repeat(64);
export const IMAGE_B = "b".repeat(64);
export const IMAGE_NEW = "c".repeat(64);

export const JOB_A = "01890a5d-ac96-774b-bcce-b302099a8061";
export const JOB_B = "01890a5d-ac96-774b-bcce-b302099a8062";
export const JOB_NEW = "01890a5d-ac96-774b-bcce-b302099a8063";

/** A row of the `jobs` export as the server encodes it. */
export type RowJson = Readonly<Record<string, unknown> & { jobId: string }>;

/** An accepted receipt, decided on 8 December 2026. */
export const acceptedRow: RowJson = {
  jobId: JOB_A,
  at: "2026-12-08T09:41:00.000Z",
  workingDay: 6,
  imageIds: [IMAGE_A],
  status: "decided",
  decision: {
    _tag: "Decision",
    jobId: JOB_A,
    outcome: "accept",
    reason: "₺385,50 with Boğaz Taksi on 7 December is local transport within clause 4.1.",
    provisional: true,
  },
};

/** A receipt handed to a person, on 9 December 2026. */
export const handedOffRow: RowJson = {
  jobId: JOB_B,
  at: "2026-12-09T18:22:00.000Z",
  workingDay: 7,
  imageIds: [IMAGE_B],
  status: "handed-off",
  handOff: { _tag: "HandOff", jobId: JOB_B },
};

export type ChatServerState = {
  rows: Array<RowJson>;
  /** The jobs export answers 500. */
  jobsFail: boolean;
  /** The image reads answer 404. */
  imagesFail: boolean;
  /** The `Job` endpoint refuses with this status and tag. */
  refuse: { status: number; tag: string } | undefined;
  /** These requests (`METHOD /path`) are answered one second later, on the test clock. */
  slow: Set<string>;
  /** Every request, as `METHOD /path`. */
  readonly requests: Array<string>;
  /** The `image` parts the `Job` endpoint received. */
  readonly images: Array<File>;
};

const imageResponse = () =>
  new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), { status: 200, headers: { "content-type": "image/jpeg" } });

const answer = (state: ChatServerState, route: string, body: unknown): Response => {
  if (route === "GET /api/exports/jobs") {
    return state.jobsFail ? new Response("boom", { status: 500 }) : json(200, { _tag: "jobs", rows: state.rows });
  }
  if (route.startsWith("GET /api/exports/images/")) {
    return state.imagesFail ? json(404, { _tag: "NotVisible" }) : imageResponse();
  }
  if (route === "POST /api/inbox/job") {
    const image = body instanceof FormData ? body.get("image") : null;
    if (image instanceof File) state.images.push(image);
    if (state.refuse !== undefined) return json(state.refuse.status, { _tag: state.refuse.tag });
    state.rows.push({
      jobId: JOB_NEW,
      at: "2026-12-10T08:05:00.000Z",
      workingDay: 8,
      imageIds: [IMAGE_NEW],
      status: "open",
    });
    return json(200, { jobId: JOB_NEW });
  }
  return json(404, {});
};

export const makeChatServer = (initial?: Partial<Omit<ChatServerState, "requests" | "images">>) => {
  const state: ChatServerState = {
    rows: [],
    jobsFail: false,
    imagesFail: false,
    refuse: undefined,
    slow: new Set(),
    ...initial,
    requests: [],
    images: [],
  };
  const httpClient = Layer.succeed(HttpClient.HttpClient)(
    HttpClient.make((request, url) =>
      Effect.suspend(() => {
        const route = `${request.method} ${url.pathname}`;
        state.requests.push(route);
        const body = request.body._tag === "FormData" ? request.body.formData : undefined;
        const respond = Effect.sync(() => HttpClientResponse.fromWeb(request, answer(state, route, body)));
        return state.slow.has(route) ? Effect.andThen(Effect.sleep("1 second"), respond) : respond;
      }),
    ),
  );
  return { state, layer: ApiClient.layerHttpClient({ baseUrl: BASE }).pipe(Layer.provide(httpClient)) };
};

export type ChatServer = ReturnType<typeof makeChatServer>;
