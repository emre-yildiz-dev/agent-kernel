/**
 * One outcome per job (story 92, REQ-517, AD-4): Record against a fresh database, with the stub pack. The partial
 * unique index `events_one_outcome` lets the first `DecisionIssued` or `HandedOff` of a job win; `appendOutcome`
 * refuses a second one with `OutcomeExists`, and `append` with `RecordUnavailable`. A reversal and a shadow run are
 * not outcomes. The record refuses DELETE, so every assertion is scoped by the test's own job.
 */
import { assert, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { events } from "@kernel/db/schema/record";
import { ImageId, JobId, RunId, UserId } from "@kernel/domain/ids";
import { WorkingDay } from "@kernel/domain/vocabulary";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { packLayer } from "@kernel/kernel/pack";
import { OutcomeExists, RecordUnavailable } from "@kernel/kernel/record/errors";
import type { PackEvent } from "@kernel/kernel/record/projection";
import { type LogicalKey, Record, recordOf } from "@kernel/kernel/record/Record";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { asc, eq } from "drizzle-orm";
import { Effect, Exit, Layer } from "effect";

type StubEvent = PackEvent<typeof stubPack>;

const uuid7 = (): string => Bun.randomUUIDv7();
const imageId = ImageId.make("a".repeat(64));

const recordLayer = Record.layer.pipe(
  Layer.provide(Layer.mergeAll(Calendar.fixed(WorkingDay.make(4)), packLayer(stubPack))),
);

const record = recordOf<typeof stubPack>();

const decisionIssued = (jobId: JobId): StubEvent => ({
  _tag: "DecisionIssued",
  jobId,
  outcome: "no",
  reason: "stub",
  provisional: true,
  by: { _tag: "Rule", rule: "stub" },
});

const handedOff = (jobId: JobId): StubEvent => ({ _tag: "HandedOff", jobId, trigger: { _tag: "Watchdog" } });

const key = (executionId: string, stepName: string): LogicalKey => ({ executionId, stepName });

/** A received job: `JobReceived` stored, the walk's execution id minted. */
const newJob = Effect.gen(function* () {
  const jobId = JobId.make(uuid7());
  const r = yield* record;
  yield* r.append({
    event: {
      _tag: "JobReceived",
      jobId,
      item: { title: "a book", imageId },
      submitter: UserId.make(uuid7()),
      policyVersionId: stubPolicyVersion.policyVersionId,
    },
  });
  return { jobId, executionId: uuid7() };
});

const typesOf = (jobId: JobId) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const rows = yield* db
      .select({ type: events.type })
      .from(events)
      .where(eq(events.jobId, jobId))
      .orderBy(asc(events.position));
    return rows.map((row) => row.type);
  });

layer(freshDatabaseLayer("one_outcome"), { timeout: 120_000 })("One outcome per job", (it) => {
  it.effect("REQ-517: a second outcome is refused with OutcomeExists; a reversal is still stored", () =>
    Effect.gen(function* () {
      const r = yield* record;
      const { jobId, executionId } = yield* newJob;
      yield* r.appendOutcome({ event: decisionIssued(jobId), key: key(executionId, "exit") });

      const refused = yield* Effect.flip(
        r.appendOutcome({ event: handedOff(jobId), key: key(executionId, "watchdog") }),
      );
      assert.instanceOf(refused, OutcomeExists);
      assert.deepStrictEqual(Object.keys(refused), ["_tag"]);
      // Through `append`, whose type carries no `OutcomeExists`, the same refusal is `RecordUnavailable`.
      const viaAppend = yield* Effect.flip(r.append({ event: handedOff(jobId), key: key(executionId, "intake") }));
      assert.instanceOf(viaAppend, RecordUnavailable);
      // An unkeyed second decision is refused as well.
      assert.instanceOf(yield* Effect.flip(r.appendOutcome({ event: decisionIssued(jobId) })), OutcomeExists);

      const reversed = yield* r.append({
        event: { _tag: "DecisionReversed", jobId, issued: "no", judged: "yes" },
      });
      assert.isTrue(reversed.appended);
      assert.deepStrictEqual(yield* typesOf(jobId), ["JobReceived", "DecisionIssued", "DecisionReversed"]);
    }).pipe(Effect.provide(recordLayer)),
  );

  it.effect("REQ-517: a decision and a hand-off appended in parallel: exactly one is stored", () =>
    Effect.gen(function* () {
      const r = yield* record;
      for (let round = 0; round < 10; round++) {
        const { jobId, executionId } = yield* newJob;
        const [decided, handed] = yield* Effect.all(
          [
            Effect.exit(r.appendOutcome({ event: decisionIssued(jobId), key: key(executionId, "exit") })),
            Effect.exit(r.appendOutcome({ event: handedOff(jobId), key: key(executionId, "watchdog") })),
          ],
          { concurrency: 2 },
        );
        const exits = [decided, handed];
        assert.strictEqual(exits.filter(Exit.isSuccess).length, 1);
        const lost = exits.find(Exit.isFailure);
        assert(lost !== undefined && Exit.isFailure(lost));
        const error = lost.cause.reasons.find((reason) => reason._tag === "Fail");
        assert.instanceOf((error as { readonly error: unknown } | undefined)?.error, OutcomeExists);
        const types = yield* typesOf(jobId);
        assert.strictEqual(types.filter((type) => type === "DecisionIssued" || type === "HandedOff").length, 1);
      }
    }).pipe(Effect.provide(recordLayer)),
  );

  it.effect("REQ-517: a refused outcome caught inside an outer transaction leaves it usable; both writes commit", () =>
    Effect.gen(function* () {
      const r = yield* record;
      const db = yield* Db;
      const { jobId, executionId } = yield* newJob;
      yield* r.appendOutcome({ event: decisionIssued(jobId), key: key(executionId, "exit") });

      yield* db.transaction(() =>
        Effect.gen(function* () {
          yield* r.append({
            event: { _tag: "VerdictReceived", jobId, judge: UserId.make(uuid7()), verdict: "yes", form: { note: "" } },
          });
          const refused = yield* Effect.flip(
            r.appendOutcome({ event: handedOff(jobId), key: key(executionId, "watchdog") }),
          );
          assert.instanceOf(refused, OutcomeExists);
          yield* r.append({ event: { _tag: "DecisionReversed", jobId, issued: "no", judged: "yes" } });
        }),
      );
      assert.deepStrictEqual(yield* typesOf(jobId), [
        "JobReceived",
        "DecisionIssued",
        "VerdictReceived",
        "DecisionReversed",
      ]);
    }).pipe(Effect.provide(recordLayer)),
  );

  it.effect("REQ-517: a repeat of an outcome under its own key stores nothing and does not fail", () =>
    Effect.gen(function* () {
      const r = yield* record;
      const decided = yield* newJob;
      const first = yield* r.appendOutcome({
        event: decisionIssued(decided.jobId),
        key: key(decided.executionId, "exit"),
      });
      const again = yield* r.appendOutcome({
        event: decisionIssued(decided.jobId),
        key: key(decided.executionId, "exit"),
      });
      assert.isTrue(first.appended);
      assert.isFalse(again.appended);
      assert.strictEqual(again.stored.id, first.stored.id);

      const handed = yield* newJob;
      const handOff = { event: handedOff(handed.jobId), key: key(handed.executionId, "watchdog") };
      assert.isTrue((yield* r.appendOutcome(handOff)).appended);
      assert.isFalse((yield* r.appendOutcome(handOff)).appended);
      // `append` answers a repeat the same way.
      assert.isFalse((yield* r.append(handOff)).appended);
      assert.deepStrictEqual(yield* typesOf(handed.jobId), ["JobReceived", "HandedOff"]);
    }).pipe(Effect.provide(recordLayer)),
  );

  it.effect("REQ-517: a shadow run's events beside a decision are stored", () =>
    Effect.gen(function* () {
      const r = yield* record;
      const { jobId, executionId } = yield* newJob;
      yield* r.appendOutcome({ event: decisionIssued(jobId), key: key(executionId, "exit") });
      const runId = RunId.make(uuid7());
      const shadowKey = key(executionId, "shadow/decide");
      const started = yield* r.append({
        event: {
          _tag: "RunStarted",
          runId,
          subject: { _tag: "Job", jobId },
          step: "shadow/decide",
          level: "student",
          purpose: "shadow",
          identity: "chooser",
          input: {
            jobId,
            topic: "books",
            size: 1,
            policyVersionId: stubPolicyVersion.policyVersionId,
            precedentIds: [],
            budgetLimit: 1_000,
          },
        },
        jobId,
        key: shadowKey,
      });
      const ended = yield* r.append({
        event: {
          _tag: "RunEnded",
          runId,
          level: "student",
          purpose: "shadow",
          identity: "chooser",
          ending: { _tag: "Proposed", proposal: { outcome: "yes", ruleId: "r1", reason: "stub", confidence: 0.9 } },
        },
        jobId,
        key: shadowKey,
      });
      assert.isTrue(started.appended);
      assert.isTrue(ended.appended);
      assert.deepStrictEqual(yield* typesOf(jobId), ["JobReceived", "DecisionIssued", "RunStarted", "RunEnded"]);
    }).pipe(Effect.provide(recordLayer)),
  );
});
