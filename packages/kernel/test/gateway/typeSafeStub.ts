/**
 * A local stub of TypeSafe's System One endpoint (story 28), shared by the TypeSafe tests and the Bedrock walk test
 * (story 27, REQ-337). It records each request's headers and JSON body and answers in TypeSafe's wire shape. It
 * listens on 127.0.0.1 only: no request leaves the machine.
 */
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { Effect } from "effect";

/** One request the stub received. */
export interface Seen {
  readonly method: string;
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: WireRequest;
}

/** The part of a System One request the tests read. */
export interface WireRequest {
  readonly model: string;
  readonly state: { readonly image?: string; readonly [key: string]: unknown };
  readonly questions: { readonly [key: string]: { readonly type: string; readonly criteria?: unknown } };
  readonly assets?: {
    readonly [ref: string]: { readonly type?: string; readonly format: string; readonly data_base64: string };
  };
}

export interface Reply {
  readonly status: number;
  readonly json: unknown;
}

/** Answers every question: a probability of 0.93, a choice of the first label with a distribution summing to 0.99. */
export const answerAll =
  (usage: boolean) =>
  (body: WireRequest): Reply => ({
    status: 200,
    json: {
      model: body.model,
      answers: Object.fromEntries(
        Object.entries(body.questions).map(([key, question]) => {
          if (question.type === "choice") {
            const labels = Object.keys(question.criteria as object);
            return [
              key,
              {
                type: "choice",
                choice: labels[0],
                probabilities: Object.fromEntries(labels.map((label, i) => [label, i === 0 ? 0.6 : 0.39])),
                confidence: 0.9,
              },
            ];
          }
          return [key, { type: "noul", noul: 0.93 }];
        }),
      ),
      ...(usage ? { usage: { input_tokens: 1234, output_tokens: 567 } } : {}),
    },
  });

export const failWith = (status: number) => (): Reply => ({
  status,
  json: { message: "stub failure", type: "stub", code: String(status) },
});

/**
 * A local System One endpoint on port 0, released with the test's scope (on failure too). `url` is the base URL the
 * provider is handed; `seen` fills with each request.
 */
export const stubEndpoint = (reply: (body: WireRequest) => Reply) =>
  Effect.acquireRelease(
    Effect.callback<{ readonly server: Server; readonly url: string; readonly seen: Array<Seen> }>((resume) => {
      const seen: Array<Seen> = [];
      const server = createServer((request, response) => {
        const chunks: Array<Buffer> = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as WireRequest;
          seen.push({ method: request.method ?? "", path: request.url ?? "", headers: request.headers, body });
          const { status, json } = reply(body);
          response.writeHead(status, { "content-type": "application/json" });
          response.end(JSON.stringify(json));
        });
      });
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        const port = typeof address === "object" && address !== null ? address.port : 0;
        resume(Effect.succeed({ server, url: `http://127.0.0.1:${port}/v1`, seen }));
      });
    }),
    ({ server }) =>
      Effect.callback<void>((resume) => {
        server.closeAllConnections();
        server.close(() => resume(Effect.void));
      }),
  );
