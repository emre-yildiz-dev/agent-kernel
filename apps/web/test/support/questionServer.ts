/**
 * A scripted kernel API for the question tests (story 70): the `Question` endpoint and the `answer` export, beside the
 * chat's `jobs` export, behind the real `ApiClient`. Every request is recorded with its JSON body. Each fixture is
 * decoded through the API's own Schema first, so a fixture the server could not send fails here, not as a silent
 * "could not load".
 */
import { QuestionCost } from "@kernel/domain/messages/out/exports/energy";
import { Effect, Layer, Schema } from "effect";
import { HttpClient, HttpClientError, type HttpClientRequest, HttpClientResponse } from "effect/http";
import { ApiClient } from "../../src/api/client.js";
import { AnswerExport } from "../../src/question/answer.js";
import { energyJson } from "../fixtures.js";
import { acceptedRow, JOB_A, JOB_B, type RowJson } from "./chatServer.js";
import { BASE, json } from "./fakeServer.js";

export const Q1 = "01890a5d-ac96-774b-bcce-b302099a8071";
export const Q2 = "01890a5d-ac96-774b-bcce-b302099a8072";
export const Q3 = "01890a5d-ac96-774b-bcce-b302099a8073";
export const EVENT_A = "01890a5d-ac96-774b-bcce-b302099a8081";
export const EVENT_B = "01890a5d-ac96-774b-bcce-b302099a8082";
const PRICE_LIST = "01890a5d-ac96-774b-bcce-b302099a8059";

/** A rejected receipt of 9 December 2026. */
export const rejectedRow: RowJson = {
  jobId: JOB_B,
  at: "2026-12-09T18:20:00.000Z",
  workingDay: 7,
  imageIds: ["b".repeat(64)],
  status: "decided",
  decision: {
    _tag: "Decision",
    jobId: JOB_B,
    outcome: "reject",
    reason: "₺7.850,00 for one night is above the ₺4.500 nightly limit of clause 4.3.",
    provisional: true,
  },
};

const jobsQuery = { _tag: "jobs", filters: {}, aggregate: { _tag: "Count" }, rowCap: 50 };

/** An answer with rows, a counted figure and a model's text that holds a number of its own. */
export const answeredJson = (questionId: string) => ({
  _tag: "answer",
  questionId,
  result: {
    _tag: "Answered",
    query: jobsQuery,
    rows: [
      { _tag: "jobs", rowId: JOB_A, row: acceptedRow },
      { _tag: "jobs", rowId: JOB_B, row: rejectedRow },
    ],
    figures: [{ name: "jobs", value: { value: 2, label: "counted" } }],
    interpretation: {
      _tag: "ModelInterpretation",
      text: "The hotel receipt was rejected 7 times over its nightly limit.",
      citedRowIds: [JOB_B],
    },
  },
});

/** The same rows with no model text: the interpreting run failed its check. */
export const rowsOnlyJson = (questionId: string) => {
  const { interpretation: _, ...result } = answeredJson(questionId).result;
  return { _tag: "answer", questionId, result };
};

/** No row matched; a model's text is sent anyway and must not be drawn. */
export const noRowsJson = (questionId: string) => ({
  _tag: "answer",
  questionId,
  result: {
    _tag: "Answered",
    query: { _tag: "jobs", filters: { fromDay: 3, toDay: 5 }, aggregate: { _tag: "Count" }, rowCap: 50 },
    rows: [],
    figures: [{ name: "jobs", value: { value: 0, label: "counted" } }],
    interpretation: { _tag: "ModelInterpretation", text: "Nothing here, 12 times.", citedRowIds: [] },
  },
});

/** The trace of one job: a failed call and a priced one. */
export const traceAnswerJson = (questionId: string) => ({
  _tag: "answer",
  questionId,
  result: {
    _tag: "Answered",
    query: { _tag: "trace", filters: { jobId: JOB_A }, aggregate: { _tag: "Count" }, rowCap: 50 },
    rows: [
      {
        _tag: "trace",
        rowId: EVENT_A,
        row: {
          eventId: EVENT_A,
          at: "2026-12-11T11:02:00.000Z",
          workingDay: 9,
          event: "ModelCallFailed",
          step: "extract/teacher",
          level: "teacher",
          failure: "timeout",
        },
      },
      {
        _tag: "trace",
        rowId: EVENT_B,
        row: {
          eventId: EVENT_B,
          at: "2026-12-11T11:02:05.000Z",
          workingDay: 9,
          event: "ModelCallMetered",
          step: "extract/teacher",
          level: "teacher",
          cost: { microUsd: 5780, label: "converted", priceListVersionId: PRICE_LIST },
        },
      },
    ],
    figures: [{ name: "trace entries", value: { value: 2, label: "counted" } }],
    interpretation: { _tag: "ModelInterpretation", text: "The first call timed out.", citedRowIds: [EVENT_A] },
  },
});

/** Story 101: a second price list, of an OpenCode-Go-style subscription entry (list-price equivalent). */
export const SUBSCRIPTION_LIST = "01890a5d-ac96-774b-bcce-b302099a8060";

/**
 * Story 101 (REQ-595, REQ-596): the total energy over a billed row (the teacher, list `PRICE_LIST`) and a
 * list-price-equivalent row (the student, `SUBSCRIPTION_LIST`). The Sum figure names both lists and both bases.
 */
export const moneySumJson = (questionId: string) => ({
  _tag: "answer",
  questionId,
  result: {
    _tag: "Answered",
    query: { _tag: "energy", filters: { fromDay: 0 }, aggregate: { _tag: "Sum", field: "microUsd" }, rowCap: 50 },
    rows: [
      {
        _tag: "energy",
        rowId: "9/-/teacher/live",
        row: {
          workingDay: 9,
          level: "teacher",
          purpose: "live",
          decisions: { value: 1, label: "counted" },
          energy: { microUsd: 7000, label: "converted", priceListVersionId: PRICE_LIST },
        },
      },
      {
        _tag: "energy",
        rowId: "9/-/student/live",
        row: {
          workingDay: 9,
          level: "student",
          purpose: "live",
          decisions: { value: 1, label: "counted" },
          energy: {
            microUsd: 5000,
            label: "converted",
            priceListVersionId: SUBSCRIPTION_LIST,
            basis: "list-price equivalent",
          },
        },
      },
    ],
    figures: [
      {
        name: "microUsd",
        value: { value: 12000, label: "converted" },
        priceListVersionIds: [PRICE_LIST, SUBSCRIPTION_LIST],
        bases: ["billed", "list-price equivalent"],
      },
    ],
  },
});

/** Story 101: the same Sum over the subscription row alone: list-price equivalent only. */
export const notionalSumJson = (questionId: string) => {
  const { result } = moneySumJson(questionId);
  return {
    _tag: "answer",
    questionId,
    result: {
      ...result,
      rows: result.rows.slice(1),
      figures: [
        {
          name: "microUsd",
          value: { value: 5000, label: "converted" },
          priceListVersionIds: [SUBSCRIPTION_LIST],
          bases: ["list-price equivalent"],
        },
      ],
    },
  };
};

/** Story 101: a money Sum as recorded before story 101: `converted`, with no price lists and no bases. */
export const oldMoneySumJson = (questionId: string) => {
  const { result } = moneySumJson(questionId);
  return {
    _tag: "answer",
    questionId,
    result: { ...result, figures: [{ name: "microUsd", value: { value: 12000, label: "converted" } }] },
  };
};

/** A question's own cost, a row of the `energy` export's `perQuestion`. */
export const questionCostJson = (questionId: string, microUsd = 7100) => ({
  questionId,
  cost: { microUsd, label: "converted", priceListVersionId: PRICE_LIST },
  workingDay: 9,
});

/** Story 102 (REQ-598): a question's own cost priced from an OpenCode-Go-style entry (list-price equivalent). */
export const notionalQuestionCostJson = (questionId: string, microUsd = 7100) => ({
  questionId,
  cost: { microUsd, label: "converted", priceListVersionId: SUBSCRIPTION_LIST, basis: "list-price equivalent" },
  workingDay: 9,
});

/** Story 102 (REQ-598): the trace of one job whose priced call came from a list-price-equivalent entry. */
export const notionalTraceAnswerJson = (questionId: string) => {
  const answer = traceAnswerJson(questionId);
  const [failed, priced] = answer.result.rows;
  return {
    ...answer,
    result: {
      ...answer.result,
      rows: [
        failed,
        {
          ...priced,
          row: {
            ...priced?.row,
            cost: {
              microUsd: 5780,
              label: "converted",
              priceListVersionId: SUBSCRIPTION_LIST,
              basis: "list-price equivalent",
            },
          },
        },
      ],
    },
  };
};

export const refusedJson = (questionId: string, refusal: string) => ({
  _tag: "answer",
  questionId,
  result: { _tag: "Refused", refusal },
});

// Every fixture decodes through the API's own Schema.
for (const fixture of [
  answeredJson(Q1),
  rowsOnlyJson(Q1),
  noRowsJson(Q1),
  traceAnswerJson(Q1),
  notionalTraceAnswerJson(Q1),
  refusedJson(Q1, "QuestionPlanningFailed"),
]) {
  Schema.decodeUnknownSync(AnswerExport)(fixture);
}
for (const fixture of [questionCostJson(Q1), notionalQuestionCostJson(Q1)])
  Schema.decodeUnknownSync(QuestionCost)(fixture);

/** What the `Question` endpoint does with the next post. */
export type PostAnswer =
  | { readonly _tag: "Sent"; readonly questionId: string }
  | { readonly _tag: "Refused"; readonly status: number; readonly tag: string }
  | { readonly _tag: "Down" }
  | { readonly _tag: "Broken" };

export type QuestionState = {
  rows: Array<RowJson>;
  /** The next answers of the `Question` endpoint, in order; when empty, a 500. */
  posts: Array<PostAnswer>;
  /** The `answer` export by question id: a body, `"fail"` (500), or nothing yet (409 `NotYetIssued`). */
  answers: Map<string, unknown>;
  /** The `energy` export's `perQuestion` rows (story 71): a question's own cost. */
  perQuestion: Array<unknown>;
  /** Every request, as `METHOD /path`. */
  readonly requests: Array<string>;
  /** The JSON bodies the `Question` endpoint received. */
  readonly questions: Array<unknown>;
};

export const makeQuestionState = (initial?: Partial<Omit<QuestionState, "requests" | "questions">>): QuestionState => ({
  rows: [],
  posts: [],
  answers: new Map(),
  perQuestion: [],
  ...initial,
  requests: [],
  questions: [],
});

const bodyOf = (request: HttpClientRequest.HttpClientRequest): unknown =>
  request.body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(request.body.body)) : undefined;

/**
 * The question routes: a response, `"down"` for no response at all, or `undefined` for a route they do not own.
 */
export const questionRoute = (
  state: QuestionState,
  request: HttpClientRequest.HttpClientRequest,
  route: string,
): Response | "down" | undefined => {
  if (route === "POST /api/inbox/question") {
    state.questions.push(bodyOf(request));
    const next = state.posts.shift();
    if (next === undefined || next._tag === "Broken") return new Response("boom", { status: 500 });
    if (next._tag === "Down") return "down";
    if (next._tag === "Refused") return json(next.status, { _tag: next.tag });
    return json(200, { questionId: next.questionId });
  }
  if (route === "GET /api/exports/energy") return json(200, { ...energyJson, perQuestion: state.perQuestion });
  const answer = /^GET \/api\/exports\/answers\/(.+)$/.exec(route);
  if (answer !== null) {
    const body = state.answers.get(answer[1] ?? "");
    if (body === undefined) return json(409, { _tag: "NotYetIssued" });
    if (body === "fail") return new Response("boom", { status: 500 });
    return json(200, body);
  }
  return undefined;
};

/** The chat's routes and the question routes over the real `ApiClient`. */
export const makeQuestionServer = (initial?: Partial<Omit<QuestionState, "requests" | "questions">>) => {
  const state = makeQuestionState(initial);
  const httpClient = Layer.succeed(HttpClient.HttpClient)(
    HttpClient.make((request, url) =>
      Effect.suspend(() => {
        const route = `${request.method} ${url.pathname}`;
        state.requests.push(route);
        const own = questionRoute(state, request, route);
        if (own === "down") {
          return Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({ request, description: "no response" }),
            }),
          );
        }
        const response =
          own ??
          (route === "GET /api/exports/jobs"
            ? json(200, { _tag: "jobs", rows: state.rows })
            : route.startsWith("GET /api/exports/images/")
              ? new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), {
                  status: 200,
                  headers: { "content-type": "image/jpeg" },
                })
              : json(404, {}));
        return Effect.succeed(HttpClientResponse.fromWeb(request, response));
      }),
    ),
  );
  return { state, layer: ApiClient.layerHttpClient({ baseUrl: BASE }).pipe(Layer.provide(httpClient)) };
};

export type QuestionServer = ReturnType<typeof makeQuestionServer>;
