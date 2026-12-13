/**
 * The server's transport as a process (story 25): `src/main.ts` spawned on a fresh, bootstrapped database of its own,
 * every row of the plan's I/O matrix that needs a running server.
 *
 * REQ-131 the principal from the session, REQ-132 role refusals, REQ-134 decoding at the boundary, REQ-341 and REQ-354
 * the image round trip, the decision's visibility, REQ-137 the update stream (and an idle stream kept open), REQ-276 a
 * notification from another process and the listener's return after a lost connection, REQ-277 a missed notification,
 * REQ-529 and REQ-530 the notices per role, REQ-138 no upgrade, and no route outside the API.
 *
 * Events the server cannot be asked to append (a queue draw, a reversal, a step, a question) are appended from this
 * process through Record, as the worker would.
 */
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { SeedLive } from "@kernel/auth/SeedLive";
import { UserSeeder } from "@kernel/auth/service/UserSeeder";
import { PasswordHashConfig } from "@kernel/config/PasswordHashConfig";
import type { Db } from "@kernel/db/Db";
import { JobId, QuestionId, UserId } from "@kernel/domain/ids";
import { type ModelReference, type Role, WorkingDay } from "@kernel/domain/vocabulary";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import type { Price } from "@kernel/kernel/gateway/priceList";
import { packLayer } from "@kernel/kernel/pack";
import { Record, recordOf } from "@kernel/kernel/record/Record";
import { bootstrapDatabase } from "@kernel/kernel/settings/bootstrap";
import { receiptPack } from "@kernel/receipts/pack";
import { dbLayerFor, type FreshDatabase, freshDatabase } from "@kernel/test-utils/freshDatabase";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { type BunChild, killAll, spawnBun } from "./support/processes.js";
import { syntheticPng } from "./support/syntheticPng.js";

/** What a recorded queue draw carries besides its items (story 39): no excess, the draw's inputs as read. */
const DRAW_EXTRAS = {
  excess: 0,
  // Story 93: the record position the draw read up to.
  recordPosition: 0,
  inputs: {
    queueCapacity: 90,
    mixedInPercent: 25,
    burnIn: { steps: [], thenPercent: 5 },
    goldenSet: [],
    kindsBeingEarned: [],
    earnedKinds: [],
    rates: [],
  },
} as const;

/** The next working day to draw a queue on: the queue projection holds one draw per day (story 39). */
let drawDay = 500;
const nextDrawDay = () => WorkingDay.make(++drawDay);

const TEST_TIMEOUT = 120_000;
const SECRET = "a-session-secret-of-at-least-32-chars!";
const PASSWORD = "correct-horse-battery-staple";

const USERS: ReadonlyArray<{ readonly name: string; readonly role: Role }> = [
  { name: "mert.kaya", role: "operator" },
  { name: "zeynep.arslan", role: "finance" },
  { name: "burak.celik", role: "finance" },
  { name: "ayse.demir", role: "employee" },
  { name: "can.yilmaz", role: "employee" },
];

const priced = (reference: ModelReference): Price => ({
  ...reference,
  inputMicroUsdPerMillion: 1,
  outputMicroUsdPerMillion: 1,
  maxOutputTokens: 1_000_000,
});

/** Typed by hand: `DbServices` names `@effect/sql-pg`'s services, which this app's types do not resolve. */
const dbOf = (url: string, poolSize = 1): Layer.Layer<Db | SqlClient, SqlError> => dbLayerFor(url, poolSize);

/** Bootstraps `url` in simulation with the users, all with `PASSWORD`. */
const bootstrap = (url: string) => {
  const reference = (modelId: string): ModelReference => ({ provider: "scripted", modelId });
  const [student, teacher, scoring] = [reference("s-student"), reference("s-teacher"), reference("s-scoring")];
  const seedUsers = Effect.gen(function* () {
    const seeder = yield* UserSeeder;
    for (const user of USERS) {
      const seeded = yield* seeder.seedUser({ ...user, password: PASSWORD });
      if (Option.isNone(seeded)) return yield* Effect.die(new Error(`seed user ${user.name} exists`));
    }
    return USERS.length;
  });
  const hashConfig = Layer.succeed(PasswordHashConfig, {
    argon2MemoryCost: 65536,
    argon2TimeCost: 3,
    argon2Parallelism: 1,
    hashConcurrency: 4,
  });
  return Effect.runPromise(
    bootstrapDatabase(
      {
        mode: "simulation",
        anchorDate: "2026-12-01",
        student,
        teacher,
        scoring,
        prices: [priced(student), priced(teacher), priced(scoring)],
        users: USERS,
      },
      seedUsers,
    ).pipe(
      Effect.provide(
        Layer.mergeAll(SeedLive.pipe(Layer.provide(hashConfig)), packLayer(receiptPack)).pipe(
          Layer.provideMerge(dbOf(url)),
        ),
      ),
    ),
  );
};

/** Runs `effect` against the server's database from this process: Record as the worker has it. */
const inRecord = <A, E>(effect: Effect.Effect<A, E, Record | Db | SqlClient>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(
        Record.layer.pipe(
          Layer.provideMerge(Layer.mergeAll(Calendar.layer, packLayer(receiptPack))),
          Layer.provideMerge(dbOf(database.url)),
        ),
      ),
    ),
  );

const record = recordOf<typeof receiptPack>();

/** Appends `event` from this process and returns its id. */
const appendHere = (event: unknown) =>
  inRecord(
    Effect.map(
      Effect.flatMap(record, (r) => r.append({ event: event as never })),
      ({ stored }) => stored.id,
    ),
  );

const countEvents = () =>
  inRecord(
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const rows = yield* sql.unsafe<{ readonly n: string }>(`select count(*)::text as n from record.events`);
      return Number(rows[0]?.n ?? -1);
    }),
  );

const freePort = (): number => {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = probe.port;
  probe.stop(true);
  return port;
};

let database: FreshDatabase;
let server: { readonly child: BunChild; readonly base: string };
const cookies: { [name: string]: string } = {};
const ids: { [name: string]: string } = {};

const startServer = async (url: string) => {
  const port = freePort();
  const child = spawnBun("server.ts", {
    DATABASE_URL: url,
    AUTH_SECRET: SECRET,
    PORT: String(port),
    TELEMETRY_EXPORT: "false",
    OTEL_ENDPOINT: "http://127.0.0.1:9",
    CLUSTER_POOL_SIZE: "2",
    DB_POOL_SIZE: "3",
  });
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.ended()) throw new Error(`the server exited before answering\n${child.transcript()}`);
    try {
      await fetch(`${base}/api/exports/session`);
      return { child, base };
    } catch {
      await Bun.sleep(100);
    }
  }
  throw new Error(`the server did not answer\n${child.transcript()}`);
};

const as = (name: string, path: string, init: RequestInit = {}) =>
  fetch(`${server.base}${path}`, { ...init, headers: { ...init.headers, cookie: `session=${cookies[name]}` } });

const postJson = (name: string, path: string, body: unknown) =>
  as(name, path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

const postJob = (name: string, bytes: Uint8Array | undefined, extra: { readonly [key: string]: string } = {}) => {
  const form = new FormData();
  if (bytes !== undefined)
    form.append("image", new Blob([bytes as Uint8Array<ArrayBuffer>], { type: "image/png" }), "receipt.png");
  for (const [key, value] of Object.entries(extra)) form.append(key, value);
  return as(name, "/api/inbox/job", { method: "POST", body: form });
};

const bodyOf = async (response: Response) => {
  const text = await response.text();
  try {
    return JSON.parse(text) as { readonly [key: string]: unknown };
  } catch {
    return { text };
  }
};

interface Notice {
  readonly _tag: string;
  readonly eventId: string;
  readonly subject?: { readonly _tag: string; readonly jobId?: string; readonly questionId?: string };
}

/** An open update stream: the notices received so far, the keep-alive comments, and a way to wait for one. */
const openFeed = async (name: string) => {
  const controller = new AbortController();
  const response = await as(name, "/api/exports/updates", { signal: controller.signal });
  expect(response.status, server.child.transcript()).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  const notices: Array<Notice> = [];
  const comments: Array<string> = [];
  let ended = false;
  let buffer = "";
  void (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let end = buffer.indexOf("\n\n");
        while (end >= 0) {
          for (const line of buffer.slice(0, end).split("\n")) {
            if (line.startsWith("data:")) notices.push(JSON.parse(line.slice(5).trim()) as Notice);
            else if (line.startsWith(":")) comments.push(line);
          }
          buffer = buffer.slice(end + 2);
          end = buffer.indexOf("\n\n");
        }
      }
    } catch {
      // aborted
    }
    ended = true;
  })();
  // The subscription starts when the body is first read.
  await Bun.sleep(500);
  const waitFor = async (found: (notice: Notice) => boolean, ms = 15_000) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      const notice = notices.find(found);
      if (notice !== undefined) return notice;
      if (ended) throw new Error(`the stream of ${name} ended`);
      await Bun.sleep(50);
    }
    throw new Error(`no matching notice for ${name} within ${ms} ms: ${JSON.stringify(notices)}`);
  };
  return { notices, comments, waitFor, ended: () => ended, close: () => controller.abort() };
};

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

beforeAll(async () => {
  database = await freshDatabase("server_transport");
  await bootstrap(database.url);
  server = await startServer(database.url);
  for (const { name } of USERS) {
    const response = await fetch(`${server.base}/api/auth/sign-in`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, password: PASSWORD }),
    });
    expect(response.status, server.child.transcript()).toBe(200);
    const [header] = response.headers.getSetCookie();
    cookies[name] = (header ?? "").split(";")[0]?.split("=")[1] ?? "";
    ids[name] = String((await bodyOf(response)).userId);
  }
}, TEST_TIMEOUT);

afterAll(async () => {
  await killAll();
  await database?.drop();
}, TEST_TIMEOUT);

describe("the server carries the in messages and the exports (story 25)", () => {
  it(
    "acceptance, REQ-131, REQ-137, REQ-341, REQ-354: a Job is taken from the session's employee, listed, streamed and its image read back",
    async () => {
      const feed = await openFeed("ayse.demir");
      const bytes = syntheticPng(1, 400, 300);
      // A payload naming another submitter is ignored (REQ-131).
      const response = await postJob("ayse.demir", bytes, { submitter: ids["can.yilmaz"] ?? "", userId: "x" });
      const body = await bodyOf(response);
      expect(response.status, `${JSON.stringify(body)}\n${server.child.transcript()}`).toBe(200);
      expect(Object.keys(body)).toEqual(["jobId"]);
      const jobId = String(body.jobId);

      const notice = await feed.waitFor((n) => n.subject?.jobId === jobId);
      expect(notice).toMatchObject({ _tag: "updates", subject: { _tag: "Job", jobId } });
      feed.close();

      const own = (await bodyOf(await as("ayse.demir", "/api/exports/jobs"))) as {
        readonly rows: ReadonlyArray<{ readonly jobId: string; readonly imageIds: ReadonlyArray<string> }>;
      };
      const row = own.rows.find((r) => r.jobId === jobId);
      expect(row).toBeDefined();
      const theirs = (await bodyOf(await as("can.yilmaz", "/api/exports/jobs"))) as {
        readonly rows: ReadonlyArray<{ readonly jobId: string }>;
      };
      expect(theirs.rows.map((r) => r.jobId)).not.toContain(jobId);

      // REQ-341, REQ-354: the same bytes to the submitter and the operator; their SHA-256 is the image id.
      const imageId = row?.imageIds[0] ?? "";
      expect(imageId).toBe(sha256(bytes));
      for (const reader of ["ayse.demir", "mert.kaya"]) {
        const image = await as(reader, `/api/exports/images/${imageId}`);
        expect(image.status, reader).toBe(200);
        expect(image.headers.get("content-type")).toBe("image/png");
        const read = new Uint8Array(await image.arrayBuffer());
        expect(sha256(read), reader).toBe(imageId);
        expect([...read]).toEqual([...bytes]);
      }
      // Finance sees an image only of a job in its queue (story 39); another employee never sees it.
      const finance = await as("zeynep.arslan", `/api/exports/images/${imageId}`);
      expect([finance.status, (await bodyOf(finance))._tag]).toEqual([404, "NotVisible"]);
      const other = await as("can.yilmaz", `/api/exports/images/${imageId}`);
      expect([other.status, (await bodyOf(other))._tag]).toEqual([404, "NotVisible"]);
      ids.firstJob = jobId;

      // REQ-354, finance's half: a second job, drawn into the queue, reads back as the same bytes.
      const queuedBytes = syntheticPng(3, 360, 280);
      const queued = await bodyOf(await postJob("ayse.demir", queuedBytes));
      await appendHere({
        _tag: "QueueDrawn",
        ...DRAW_EXTRAS,
        workingDay: nextDrawDay(),
        items: [{ jobId: JobId.make(String(queued.jobId)), stratum: "solo" }],
      });
      const queuedImageId = sha256(queuedBytes);
      const financeRead = await as("zeynep.arslan", `/api/exports/images/${queuedImageId}`);
      expect(financeRead.status).toBe(200);
      const financeBytes = new Uint8Array(await financeRead.arrayBuffer());
      expect(sha256(financeBytes)).toBe(queuedImageId);
      expect([...financeBytes]).toEqual([...queuedBytes]);
    },
    TEST_TIMEOUT,
  );

  it(
    "REQ-132: wrong roles are refused with 403 RoleRefused, at the session and inside a handler",
    async () => {
      const queue = await as("ayse.demir", "/api/exports/finance-queue");
      expect([queue.status, (await bodyOf(queue))._tag]).toEqual([403, "RoleRefused"]);
      const change = await postJson("zeynep.arslan", "/api/inbox/operator-change", {
        _tag: "AdvanceWorkingDay",
        why: "a test",
      });
      expect([change.status, (await bodyOf(change))._tag]).toEqual([403, "RoleRefused"]);
      const before = await countEvents();
      const verdict = await postJson("mert.kaya", "/api/inbox/human-verdict", {
        _tag: "FinanceVerdict",
        jobId: ids.firstJob,
        verdict: "accept",
        form: { band: "local", clause: "4.1", category: "transport", reason: "A taxi fare." },
      });
      expect([verdict.status, (await bodyOf(verdict))._tag]).toEqual([403, "RoleRefused"]);
      expect(await countEvents()).toBe(before);
    },
    TEST_TIMEOUT,
  );

  it(
    "REQ-134: a Job with no image and an undecodable verdict are refused with 4xx before the kernel",
    async () => {
      const before = await countEvents();
      const noImage = await postJob("ayse.demir", undefined, { title: "no image" });
      expect(noImage.status).toBeGreaterThanOrEqual(400);
      expect(noImage.status).toBeLessThan(500);
      const empty = await postJson("zeynep.arslan", "/api/inbox/human-verdict", {});
      expect(empty.status).toBe(400);
      expect(await countEvents()).toBe(before);
    },
    TEST_TIMEOUT,
  );

  it(
    "the decision: 409 NotYetIssued for the submitter's open job, 404 NotVisible for another employee's",
    async () => {
      const own = await as("ayse.demir", `/api/decisions/${ids.firstJob}`);
      expect([own.status, (await bodyOf(own))._tag]).toEqual([409, "NotYetIssued"]);
      const other = await as("can.yilmaz", `/api/decisions/${ids.firstJob}`);
      expect([other.status, (await bodyOf(other))._tag]).toEqual([404, "NotVisible"]);
      const handOff = await as("zeynep.arslan", `/api/hand-offs/${ids.firstJob}`);
      expect([handOff.status, (await bodyOf(handOff))._tag]).toEqual([409, "NotYetIssued"]);
    },
    TEST_TIMEOUT,
  );

  it(
    "a verdict on a job in no queue is 409 VerdictRefused; AdvanceWorkingDay is 202 in simulation; a PolicyVersion is 202",
    async () => {
      const verdict = await postJson("zeynep.arslan", "/api/inbox/human-verdict", {
        _tag: "FinanceVerdict",
        jobId: ids.firstJob,
        verdict: "accept",
        form: { band: "local", clause: "4.1", category: "transport", reason: "A taxi fare." },
      });
      expect([verdict.status, (await bodyOf(verdict))._tag]).toEqual([409, "VerdictRefused"]);
      const advance = await postJson("mert.kaya", "/api/inbox/operator-change", {
        _tag: "AdvanceWorkingDay",
        why: "a test",
      });
      // Built by story 39: a simulation database takes it (ModeMismatch, the live refusal, is mapped in transport.test.ts).
      expect([advance.status, (await bodyOf(advance))._tag]).toEqual([202, undefined]);
      const policy = await postJson("mert.kaya", "/api/inbox/policy-version", {
        _tag: "PolicyVersion",
        policy: receiptPack.defaults.policy,
      });
      expect(policy.status, JSON.stringify(await bodyOf(policy))).toBe(202);
    },
    TEST_TIMEOUT,
  );

  it(
    "a finance review of an unknown precedent proposal is 404 ProposalNotFound (story 57)",
    async () => {
      const review = await postJson("zeynep.arslan", "/api/inbox/human-verdict", {
        _tag: "Review",
        subject: { _tag: "Precedent", proposalId: Bun.randomUUIDv7() },
        approve: true,
      });
      expect([review.status, (await bodyOf(review))._tag]).toEqual([404, "ProposalNotFound"]);
    },
    TEST_TIMEOUT,
  );

  it(
    "every other variant passes the boundary and the Inbox's own decode and reaches its handler",
    async () => {
      const uuid = () => Bun.randomUUIDv7();
      const variants: ReadonlyArray<readonly [string, string, unknown]> = [
        ["ayse.demir", "/api/inbox/question", { _tag: "Question", text: "How many taxi fares this week?" }],
        ["mert.kaya", "/api/inbox/question", { _tag: "Question", text: "How many receipts today?" }],
        [
          "zeynep.arslan",
          "/api/inbox/human-verdict",
          { _tag: "Review", subject: { _tag: "Precedent", proposalId: uuid() }, approve: true },
        ],
        [
          "mert.kaya",
          "/api/inbox/human-verdict",
          { _tag: "Override", kind: "transport/taxi", earned: false, reason: "x" },
        ],
        // A setting no later test reads: a built Propose (story 74) applies it to this file's database.
        [
          "mert.kaya",
          "/api/inbox/operator-change",
          { _tag: "Propose", setting: "queueCapacity", value: 120, why: "x" },
        ],
        ["mert.kaya", "/api/inbox/operator-change", { _tag: "Confirm", changeId: uuid(), why: "x" }],
        ["mert.kaya", "/api/inbox/operator-change", { _tag: "RequestPromotion", bundleVersionId: uuid(), why: "x" }],
        [
          "mert.kaya",
          "/api/inbox/operator-change",
          {
            _tag: "PublishBundle",
            bundle: {
              model: { provider: "scripted", modelId: "s-student" },
              memoryVersionId: uuid(),
              instructions: receiptPack.defaults.instructions,
              examples: [],
              values: receiptPack.defaults.bundleValues,
            },
            why: "x",
          },
        ],
      ];
      // Built variants answer for themselves as their stories land (Propose: story 74); here each must only reach a
      // handler: never refused at the boundary (400) and never a server fault (500).
      for (const [name, path, message] of variants) {
        const response = await postJson(name, path, message);
        const label = `${name} ${(message as { readonly _tag: string })._tag}`;
        const tag = (await bodyOf(response))._tag;
        expect(response.status, `${label}: ${String(tag)}`).not.toBe(400);
        expect(response.status, `${label}: ${String(tag)}`).not.toBe(500);
        expect(tag, label).not.toBe("MessageRefused");
      }
    },
    TEST_TIMEOUT,
  );

  it(
    "REQ-529, REQ-530, INV-16: each role hears only what its exports may show; finance hears the draw, nothing, its verdict",
    async () => {
      const [employee, otherEmployee, finance, operator] = await Promise.all([
        openFeed("ayse.demir"),
        openFeed("can.yilmaz"),
        openFeed("zeynep.arslan"),
        openFeed("mert.kaya"),
      ]);
      const job = await bodyOf(await postJob("ayse.demir", syntheticPng(2, 320, 320)));
      const jobId = String(job.jobId);
      const received = await operator.waitFor((n) => n.subject?.jobId === jobId);

      const drawn = await appendHere({
        _tag: "QueueDrawn",
        ...DRAW_EXTRAS,
        workingDay: nextDrawDay(),
        items: [{ jobId: JobId.make(jobId), stratum: "solo" }],
      });
      // A precedent proposed from the queued, unjudged job: finance hears it by its event id only.
      const proposal = await appendHere({
        _tag: "PrecedentProposed",
        proposalId: Bun.randomUUIDv7(),
        jobId,
        runId: Bun.randomUUIDv7(),
        kind: "transport/taxi",
        precedent: { policyRef: "4.1", ruling: "A taxi fare within the city is covered." },
      });
      const reversal = await appendHere({ _tag: "DecisionReversed", jobId, issued: "accept", judged: "reject" });
      const step = await appendHere({ _tag: "IntakeChecked", jobId, probability: 0.9, threshold: 0.5, passed: true });
      const decided = await appendHere({
        _tag: "DecisionIssued",
        jobId,
        outcome: "accept",
        reason: "Clause 4.1 covers taxi fares.",
        provisional: true,
        by: { _tag: "Rule", rule: "r1" },
      });
      const question = await appendHere({
        _tag: "QuestionReceived",
        questionId: QuestionId.make(Bun.randomUUIDv7()),
        asker: UserId.make(ids["can.yilmaz"] ?? ""),
        role: "employee",
        text: "How many taxi fares this week?",
      });
      const verdict = await postJson("zeynep.arslan", "/api/inbox/human-verdict", {
        _tag: "FinanceVerdict",
        jobId,
        verdict: "accept",
        form: { band: "local", clause: "4.1", category: "transport", reason: "A taxi fare." },
      });
      expect(verdict.status, JSON.stringify(await bodyOf(verdict))).toBe(202);

      // The operator hears every event, in append order; the verdict is the last of the job's.
      for (const eventId of [drawn, proposal, reversal, step, decided, question]) {
        await operator.waitFor((n) => n.eventId === eventId);
      }
      const ownVerdict = await operator.waitFor((n) => n.subject?.jobId === jobId && n.eventId > decided);
      const ours = new Set([received.eventId, drawn, proposal, reversal, step, decided, question, ownVerdict.eventId]);

      // Finance: the draw, then nothing about the job, then its own verdict (REQ-530).
      await finance.waitFor((n) => n.eventId === ownVerdict.eventId);
      expect(finance.notices.filter((n) => ours.has(n.eventId)).map((n) => n.eventId)).toEqual([
        drawn,
        proposal,
        ownVerdict.eventId,
      ]);
      expect(finance.notices.find((n) => n.eventId === proposal)).toEqual({ _tag: "updates", eventId: proposal });
      // The employee: what its exports show of its own job (received, decided), never the draw, the proposal, the
      // reversal, the step, the verdict or another employee's question (REQ-529). The verdict is the last append and
      // finance has heard it, so a notice of it to the employee would have arrived by now.
      await employee.waitFor((n) => n.eventId === decided);
      await Bun.sleep(500);
      expect(employee.notices.filter((n) => ours.has(n.eventId)).map((n) => n.eventId)).toEqual([
        received.eventId,
        decided,
      ]);
      // The other employee: nothing of the job; its own question, with the question as subject (story 69).
      await otherEmployee.waitFor((n) => n.eventId === question);
      await Bun.sleep(500);
      expect(otherEmployee.notices.filter((n) => ours.has(n.eventId)).map((n) => n.eventId)).toEqual([question]);
      expect(operator.notices.filter((n) => ours.has(n.eventId)).length).toBe(ours.size);
      for (const feed of [employee, otherEmployee, finance, operator]) {
        expect(feed.ended()).toBe(false);
        feed.close();
      }
    },
    TEST_TIMEOUT,
  );

  it(
    "REQ-529 against the running server: an employee hears its own jobs' image and outcome events, nothing of another's",
    async () => {
      const [ayse, can] = await Promise.all([openFeed("ayse.demir"), openFeed("can.yilmaz")]);
      // Each job's `JobReceived` carries its image: the image event.
      const handedOff = String((await bodyOf(await postJob("ayse.demir", syntheticPng(4, 300, 300)))).jobId);
      const decided = String((await bodyOf(await postJob("can.yilmaz", syntheticPng(5, 300, 300)))).jobId);
      const ayseReceived = await ayse.waitFor((n) => n.subject?.jobId === handedOff);
      const canReceived = await can.waitFor((n) => n.subject?.jobId === decided);
      // The two outcome events, one job each (a job holds one outcome, story 92).
      const handOff = await appendHere({ _tag: "HandedOff", jobId: handedOff, trigger: { _tag: "CallFailed" } });
      const decision = await appendHere({
        _tag: "DecisionIssued",
        jobId: decided,
        outcome: "accept",
        reason: "Clause 4.1 covers taxi fares.",
        provisional: true,
        by: { _tag: "Rule", rule: "r1" },
      });
      await ayse.waitFor((n) => n.eventId === handOff);
      await can.waitFor((n) => n.eventId === decision);
      // Both feeds have heard the last append of the other's job by now, had it been sent to them.
      await Bun.sleep(500);
      const mine = new Set([ayseReceived.eventId, handOff]);
      const theirs = new Set([canReceived.eventId, decision]);
      expect(ayse.notices.filter((n) => mine.has(n.eventId) || theirs.has(n.eventId)).map((n) => n.eventId)).toEqual([
        ayseReceived.eventId,
        handOff,
      ]);
      expect(can.notices.filter((n) => mine.has(n.eventId) || theirs.has(n.eventId)).map((n) => n.eventId)).toEqual([
        canReceived.eventId,
        decision,
      ]);
      expect(ayse.notices.some((n) => n.subject?.jobId === decided)).toBe(false);
      expect(can.notices.some((n) => n.subject?.jobId === handedOff)).toBe(false);
      for (const feed of [ayse, can]) feed.close();
    },
    TEST_TIMEOUT,
  );

  it(
    "REQ-276, REQ-277: an append from another process reaches the stream; a lost LISTEN ends it, and a reconnected stream hears again",
    async () => {
      const feed = await openFeed("mert.kaya");
      const first = await appendHere({
        _tag: "QueueDrawn",
        ...DRAW_EXTRAS,
        workingDay: nextDrawDay(),
        items: [],
      });
      await feed.waitFor((n) => n.eventId === first);

      // End the server's LISTEN connection: only this database's, so no other process is touched.
      const ended = await inRecord(
        Effect.gen(function* () {
          const sql = yield* SqlClient;
          return yield* sql.unsafe<{ readonly ended: boolean }>(
            `select pg_terminate_backend(pid) as ended from pg_stat_activity
             where datname = current_database() and pid <> pg_backend_pid() and query ilike 'listen%'`,
          );
        }),
      );
      expect(ended.length, "the server's LISTEN connection").toBeGreaterThan(0);

      // Appended while no one listens: the notice may be lost, the record is not (REQ-277).
      const missed = await appendHere({
        _tag: "IntakeChecked",
        jobId: ids.firstJob,
        probability: 0.8,
        threshold: 0.5,
        passed: true,
      });
      const trace = await as("mert.kaya", `/api/exports/trace/${ids.firstJob}`);
      expect(trace.status).toBe(200);
      const entries = ((await bodyOf(trace)) as { readonly entries: ReadonlyArray<{ readonly eventId: string }> })
        .entries;
      expect(entries.map((entry) => entry.eventId)).toContain(missed);
      // The lost LISTEN ENDS the open stream, so the client can tell: its event stream reconnects and re-reads.
      const endedBy = Date.now() + 10_000;
      while (!feed.ended() && Date.now() < endedBy) await Bun.sleep(50);
      expect(feed.ended(), server.child.transcript()).toBe(true);
      expect(server.child.transcript()).toContain("update listener lost");

      // A reconnecting client: a stream opened before the hub listens again ends at once; one opened after hears.
      const deadline = Date.now() + 30_000;
      let heard = false;
      while (!heard && Date.now() < deadline) {
        const reconnected = await openFeed("mert.kaya");
        const again = await appendHere({
          _tag: "QueueDrawn",
          ...DRAW_EXTRAS,
          workingDay: nextDrawDay(),
          items: [],
        });
        heard = await reconnected
          .waitFor((n) => n.eventId === again, 2_000)
          .then(
            () => true,
            () => false,
          );
        reconnected.close();
      }
      expect(heard, server.child.transcript()).toBe(true);
      feed.close();
    },
    TEST_TIMEOUT,
  );

  it(
    "REQ-137: an idle stream stays open for more than 15 s and still delivers",
    async () => {
      const feed = await openFeed("mert.kaya");
      await Bun.sleep(16_000);
      expect(feed.ended()).toBe(false);
      expect(feed.comments.length).toBeGreaterThan(0);
      const later = await appendHere({ _tag: "QueueDrawn", ...DRAW_EXTRAS, workingDay: nextDrawDay(), items: [] });
      await feed.waitFor((n) => n.eventId === later);
      feed.close();
    },
    TEST_TIMEOUT,
  );

  it(
    "REQ-138: a request to upgrade the update stream to a WebSocket is not switched; no route outside the API",
    async () => {
      const { port } = new URL(server.base);
      const statusLine = await new Promise<string>((resolve, reject) => {
        let received = "";
        Bun.connect({
          hostname: "127.0.0.1",
          port: Number(port),
          socket: {
            open(socket) {
              socket.write(
                [
                  "GET /api/exports/updates HTTP/1.1",
                  `Host: 127.0.0.1:${port}`,
                  `Cookie: session=${cookies["mert.kaya"]}`,
                  "Connection: Upgrade",
                  "Upgrade: websocket",
                  "Sec-WebSocket-Version: 13",
                  "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
                  "",
                  "",
                ].join("\r\n"),
              );
            },
            data(socket, data) {
              received += new TextDecoder().decode(data);
              const line = received.split("\r\n")[0];
              if (line !== undefined && received.includes("\r\n")) {
                resolve(line);
                socket.end();
              }
            },
            error(_socket, error) {
              reject(error);
            },
          },
        }).catch(reject);
      });
      expect(statusLine).toMatch(/^HTTP\/1\.1 \d{3}/);
      expect(statusLine).not.toContain("101");

      for (const path of ["/", "/api", "/api/exports", "/api/ws", "/api/inbox/job/extra", "/metrics"]) {
        const response = await as("mert.kaya", path);
        expect(response.status, path).toBe(404);
      }
    },
    TEST_TIMEOUT,
  );

  it(
    "no request of this file ended as a server fault, and the lost LISTEN was logged by its tag only",
    async () => {
      const output = [...server.child.stdout, ...server.child.stderr].join("\n");
      expect(output, server.child.transcript()).not.toContain("undeclared failure");
      expect(output).toContain("update listener lost");
      expect(output).not.toContain(database.url);
      expect(output).not.toMatch(/^\s+at\s/m);
    },
    TEST_TIMEOUT,
  );
});
