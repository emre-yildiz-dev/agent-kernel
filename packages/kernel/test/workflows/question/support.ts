/**
 * What the integration tests of `question@1` share (story 69): the kernel's services over the file's fresh database
 * with the stub pack (Record, fixed Settings and Calendar, prices, the gateway with a provider slot), the Outbox
 * behind a wrapper that counts its `export` calls, the Inbox, and the question's handler on a fresh in-memory engine;
 * a driver that asks a question and waits for its end; readers of a question's events; provider doubles for the
 * analyst.
 */
import { assert } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { events } from "@kernel/db/schema/record";
import type { Principal } from "@kernel/domain/api/session";
import { JobId, type QuestionId, type UserId } from "@kernel/domain/ids";
import { WorkingDay } from "@kernel/domain/vocabulary";
import { WorkflowTestLive } from "@kernel/durable/testing";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Gateway } from "@kernel/kernel/gateway/Gateway";
import { type PriceList, PriceLists } from "@kernel/kernel/gateway/priceList";
import type { ProviderLayer, ProviderOverrides } from "@kernel/kernel/gateway/providers";
import { Inbox } from "@kernel/kernel/inbox/Inbox";
import { Reviews } from "@kernel/kernel/memory/Reviews";
import { Outbox, type OutboxShape } from "@kernel/kernel/outbox/Outbox";
import { packLayer } from "@kernel/kernel/pack";
import { RecordUnavailable } from "@kernel/kernel/record/errors";
import { Record } from "@kernel/kernel/record/Record";
import { type BundleVersion, type ModelReferences, Settings } from "@kernel/kernel/settings/Settings";
import type { SettingValues } from "@kernel/kernel/settings/SettingValues";
import { questionLayer, questionWorkflow } from "@kernel/kernel/workflows/question/question";
import { walkOf } from "@kernel/kernel/workflows/walk";
import { defaultReaders, RightAnswers, layer as scriptedLayer } from "@kernel/test-utils/scriptedProvider";
import { stubBundleVersion, stubModels, stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { asc, inArray, or, sql } from "drizzle-orm";
import { Effect, Layer, Option } from "effect";
import type { Response } from "effect/ai";
import { TestClock } from "effect/testing";
import type { GenerateText } from "../../gateway/doubles.js";
import { noPrices, pngBytes, uuid7 } from "../support.js";

export const walk = walkOf(stubPack);

/** One Outbox call: the export's name and the principal it was made under. */
export interface ExportCall {
  readonly name: string;
  readonly principal: Principal;
}

/** The Outbox over the services, behind a wrapper that records every `export` call in `calls`. */
const countingOutbox = (calls: Array<ExportCall>) =>
  Layer.effect(
    Outbox,
    Effect.gen(function* () {
      const outbox = yield* Outbox;
      return Outbox.of({
        ...outbox,
        export: ((name, principal, params) => {
          calls.push({ name, principal });
          return outbox.export(name, principal, params);
        }) as OutboxShape["export"],
      });
    }),
  ).pipe(Layer.provide(Outbox.layer));

export interface EnvOptions {
  /** The scripted provider's slot by default. */
  readonly slot?: ProviderLayer<RightAnswers>;
  readonly providers?: ProviderOverrides;
  readonly bundle?: BundleVersion<typeof stubPack>;
  readonly models?: ModelReferences;
  readonly values?: SettingValues;
  readonly prices?: PriceList;
  /** An event type whose append Record refuses (`RecordUnavailable`): a crash between two appends of a step. */
  readonly refuseAppendOf?: string;
}

/** Record, refusing every append of `type`. */
const recordRefusing = (type: string) =>
  Layer.effect(
    Record,
    Effect.gen(function* () {
      const record = yield* Record;
      return Record.of({
        ...record,
        append: (input) =>
          (input.event as { readonly _tag: string })._tag === type
            ? Effect.fail(new RecordUnavailable())
            : record.append(input),
      });
    }),
  ).pipe(Layer.provide(Record.layer));

/**
 * The services, the counting Outbox, the Inbox and the question's handler on a FRESH in-memory engine. Each provide
 * of `layer` is a new engine build. `calls` holds the Outbox's export calls made since the env was made.
 */
export const questionEnv = (options: EnvOptions = {}) => {
  const calls: Array<ExportCall> = [];
  const base = Layer.mergeAll(Calendar.fixed(WorkingDay.make(3)), packLayer(stubPack));
  const services = Layer.mergeAll(
    options.refuseAppendOf === undefined ? Record.layer : recordRefusing(options.refuseAppendOf),
    Settings.fixed({
      bundle: options.bundle ?? stubBundleVersion,
      policy: stubPolicyVersion,
      models: options.models ?? stubModels,
      ...(options.values === undefined ? {} : { values: options.values }),
    }),
    PriceLists.fixed(options.prices ?? noPrices),
    RightAnswers.inMemory([], defaultReaders),
  ).pipe(Layer.provideMerge(base));
  const gateway = Gateway.layer({
    mode: "simulation",
    scripted: options.slot ?? scriptedLayer,
    ...(options.providers === undefined ? {} : { providers: options.providers }),
  }).pipe(Layer.provideMerge(services));
  const kernel = countingOutbox(calls).pipe(Layer.provideMerge(gateway));
  const engine = questionLayer.pipe(Layer.provideMerge(WorkflowTestLive), Layer.provideMerge(kernel));
  const layer = Inbox.layer(walk.workflow).pipe(Layer.provide(Reviews.layer), Layer.provideMerge(engine));
  return { layer, calls };
};

const clockState = TestClock.testClockWith((clock) => Effect.sync(() => clock.stateUnsafe()));
const livePause = TestClock.withLive(Effect.sleep("5 millis"));

/** Starts (or joins) the question's execution and waits for its stored exit, success or failure. */
export const runQuestionToEnd = (questionId: QuestionId) =>
  Effect.gen(function* () {
    const executionId = yield* questionWorkflow.execute({ questionId }, { discard: true });
    for (let i = 0; i < 6_000; i++) {
      const polled = yield* questionWorkflow.poll(executionId);
      if (Option.isSome(polled) && polled.value._tag === "Complete") return { executionId, exit: polled.value.exit };
      const { timestamp, sleeps } = yield* clockState;
      const backoff = sleeps.find(([due]) => due - timestamp <= 10_000);
      if (backoff !== undefined) yield* TestClock.adjust(backoff[0] - timestamp);
      else yield* livePause;
    }
    return assert.fail("the question did not finish");
  });

/** Starts (or joins) the question's execution and waits for its end; any backoff is reached on the test clock. */
export const runQuestion = (questionId: QuestionId) =>
  Effect.gen(function* () {
    const { executionId, exit } = yield* runQuestionToEnd(questionId);
    if (exit._tag === "Failure") return assert.fail(`the question failed: ${String(exit.cause)}`);
    return { executionId, result: exit.value };
  });

/** Sends a `Question` through the Inbox as `asker`, waits for its end, and returns its id and result. */
export const ask = (text: string, asker: Principal) =>
  Effect.gen(function* () {
    const inbox = yield* Inbox;
    const accepted = yield* inbox.accept({ _tag: "Question", text }, asker);
    const questionId = accepted.questionId;
    if (questionId === undefined) return assert.fail("the Inbox answered no question id");
    const { executionId, result } = yield* runQuestion(questionId);
    return { questionId, executionId, result };
  });

/** One stored event of a question, as the tests read it. */
export interface QuestionEvent {
  readonly type: string;
  readonly stepName: string | null;
  readonly executionId: string | null;
  readonly payload: { readonly [key: string]: unknown };
}

/**
 * Every event of the question, in append order: those that name it, itself or as their subject, and those its
 * execution appended (a `RunEnded` names no subject).
 */
export const eventsOfQuestion = (questionId: QuestionId) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const columns = {
      type: events.type,
      stepName: events.stepName,
      executionId: events.executionId,
      payload: events.payload,
    };
    const named = or(
      sql`${events.payload}->>'questionId' = ${questionId}`,
      sql`${events.payload}->'subject'->>'questionId' = ${questionId}`,
    );
    const first = yield* db.select(columns).from(events).where(named);
    const executionIds = [...new Set(first.flatMap((row) => (row.executionId === null ? [] : [row.executionId])))];
    const rows = yield* db
      .select(columns)
      .from(events)
      .where(executionIds.length === 0 ? named : or(named, inArray(events.executionId, executionIds)))
      .orderBy(asc(events.position));
    return rows.map((row) => ({ ...row, payload: row.payload as QuestionEvent["payload"] }));
  });

/** The payloads of the question's events of `type`, at `stepName` when given. */
export const ofType = (stored: ReadonlyArray<QuestionEvent>, type: string, stepName?: string) =>
  stored.filter((s) => s.type === type && (stepName === undefined || s.stepName === stepName)).map((s) => s.payload);

/** Appends one job of `submitter`: its image and `JobReceived`, as the Inbox would. */
export const seedJob = (submitter: UserId) =>
  Effect.gen(function* () {
    const record = yield* Record;
    const jobId = JobId.make(uuid7());
    const imageId = yield* record.storeImage(pngBytes(`story69:${jobId}`), "image/png");
    yield* record.append({
      event: {
        _tag: "JobReceived",
        jobId,
        item: { title: "A book", imageId },
        submitter,
        policyVersionId: stubPolicyVersion.policyVersionId,
      } as never,
    });
    return jobId;
  });

/** A structured answer: `value` as JSON text, with provider-reported totals. */
export const answerOf =
  (value: unknown, usage: { readonly input: number; readonly output: number } = { input: 10, output: 10 }) =>
  (): Effect.Effect<Array<Response.PartEncoded>> =>
    Effect.succeed([
      { type: "text", text: typeof value === "string" ? value : JSON.stringify(value) },
      {
        type: "finish",
        reason: "stop",
        usage: { inputTokens: { total: usage.input }, outputTokens: { total: usage.output } },
      },
    ]);

/** The analyst double: `planning` answers the planning call, `interpreting` the interpreting call. */
export const analystAnswers =
  (answers: { readonly planning: GenerateText; readonly interpreting: GenerateText }): GenerateText =>
  (options, limits) =>
    options.responseFormat.type === "json" && options.responseFormat.objectName === "PlannedQuery"
      ? answers.planning(options, limits)
      : answers.interpreting(options, limits);

/** The text of every message of a captured prompt, joined. */
export const promptText = (options: { readonly prompt: { readonly content: ReadonlyArray<unknown> } }): string =>
  JSON.stringify(options.prompt.content);
