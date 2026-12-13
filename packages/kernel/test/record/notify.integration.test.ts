/**
 * Record's announcement of an append (story 25, REQ-275, REQ-277, AD-20), against a fresh database: a second connection
 * listens on `RECORD_CHANNEL` while Record appends. Each notification carries the event's id and its job's, nothing
 * else; it arrives at commit, once per stored event, and never for a rollback, a repeated key or a rebuild.
 *
 * Every assertion is about the ids this test appended. "None" is shown by appending a marker afterwards: notifications
 * arrive in commit order, so once the marker's has arrived, any earlier one would have too.
 */
import { assert, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { JobId, UserId } from "@kernel/domain/ids";
import { WorkingDay } from "@kernel/domain/vocabulary";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Outbox } from "@kernel/kernel/outbox/Outbox";
import { packLayer } from "@kernel/kernel/pack";
import type { PackEvent } from "@kernel/kernel/record/projection";
import { RECORD_CHANNEL, Record, recordOf } from "@kernel/kernel/record/Record";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { Effect, Layer, Queue } from "effect";
import { TestClock } from "effect/testing";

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

type StubEvent = PackEvent<typeof stubPack>;
type Payload = { readonly [key: string]: unknown };

const uuid7 = (): string => Bun.randomUUIDv7();

const record = recordOf<typeof stubPack>();

const services = Outbox.layer.pipe(
  Layer.provideMerge(Record.layer),
  Layer.provideMerge(Layer.mergeAll(Calendar.fixed(WorkingDay.make(3)), packLayer(stubPack))),
);

const intakeChecked = (jobId: JobId): StubEvent => ({
  _tag: "IntakeChecked",
  jobId,
  probability: 0.9,
  threshold: 0.5,
  passed: true,
});

const queueDrawn = (jobId: JobId): StubEvent => ({
  _tag: "QueueDrawn",
  ...DRAW_EXTRAS,
  workingDay: nextDrawDay(),
  items: [{ jobId, stratum: "solo" }],
});

/** Listens on Record's channel on a connection of its own, for the rest of the test's scope. */
const listening = Effect.gen(function* () {
  const db = yield* Db;
  return yield* db.$client.listen(RECORD_CHANNEL);
});

/** The parsed payloads received until one names `last`; fails after 10 s. */
const until = (queue: Queue.Dequeue<{ readonly payload: string }, unknown>, last: string) =>
  Effect.gen(function* () {
    const seen: Array<Payload> = [];
    while (true) {
      const notification = yield* Queue.take(queue);
      const payload = JSON.parse(notification.payload) as Payload;
      seen.push(payload);
      if (payload.eventId === last) return seen;
    }
  }).pipe(Effect.timeout("10 seconds"), TestClock.withLive);

/** Appends an event of its own and returns its id: the marker that closes a window of "none". */
const marker = Effect.gen(function* () {
  const r = yield* record;
  const { stored } = yield* r.append({ event: intakeChecked(JobId.make(uuid7())) });
  return stored.id as string;
});

layer(freshDatabaseLayer("record_notify"), { timeout: 120_000 })("Record's NOTIFY (story 25)", (it) => {
  it.effect("REQ-275: one notification per append, ids only, at commit; two for two appends", () =>
    Effect.gen(function* () {
      const queue = yield* listening;
      const r = yield* record;
      const jobId = JobId.make(uuid7());
      const first = yield* r.append({ event: intakeChecked(jobId) });
      const second = yield* r.append({ event: queueDrawn(jobId) });
      const seen = yield* until(queue, second.stored.id);
      const ours = seen.filter((p) => p.eventId === first.stored.id || p.eventId === second.stored.id);
      assert.deepStrictEqual(ours, [
        { eventId: first.stored.id, jobId },
        // `QueueDrawn` names its jobs in its items only: Record stores it with no job id.
        { eventId: second.stored.id },
      ]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("REQ-275: none for a repeated key", () =>
    Effect.gen(function* () {
      const queue = yield* listening;
      const r = yield* record;
      const key = { executionId: uuid7(), stepName: "intake" };
      const jobId = JobId.make(uuid7());
      const first = yield* r.append({ event: intakeChecked(jobId), key });
      const repeat = yield* r.append({ event: intakeChecked(jobId), key });
      assert.isFalse(repeat.appended);
      const last = yield* marker;
      const seen = yield* until(queue, last);
      assert.strictEqual(seen.filter((p) => p.eventId === first.stored.id).length, 1);
      assert.strictEqual(seen.filter((p) => p.jobId === jobId).length, 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("REQ-275: none when an outer transaction around a nested append rolls back", () =>
    Effect.gen(function* () {
      const queue = yield* listening;
      const db = yield* Db;
      const r = yield* record;
      const jobId = JobId.make(uuid7());
      const failed = yield* Effect.flip(
        db.transaction(() =>
          Effect.gen(function* () {
            yield* r.append({ event: intakeChecked(jobId) });
            return yield* Effect.fail("roll back" as const);
          }),
        ),
      );
      assert.strictEqual(failed, "roll back");
      assert.strictEqual((yield* r.eventsOfJob(jobId)).length, 0);
      const last = yield* marker;
      const seen = yield* until(queue, last);
      assert.deepStrictEqual(
        seen.filter((p) => p.jobId === jobId),
        [],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("REQ-275: a rebuild announces nothing", () =>
    Effect.gen(function* () {
      const queue = yield* listening;
      const r = yield* record;
      const before = yield* r.append({ event: intakeChecked(JobId.make(uuid7())) });
      yield* until(queue, before.stored.id);
      yield* r.rebuild;
      const last = yield* marker;
      const seen = yield* until(queue, last);
      assert.deepStrictEqual(
        seen.map((p) => p.eventId),
        [last],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("REQ-277: an append nobody heard is read by the next refetch of the export", () =>
    Effect.gen(function* () {
      // No listener: the notification is lost. The operator's `trace` export reads the record itself.
      const r = yield* record;
      const outbox = yield* Outbox;
      const jobId = JobId.make(uuid7());
      yield* r.append({
        event: {
          _tag: "JobReceived",
          jobId,
          item: { title: "a book", imageId: yield* r.storeImage(new Uint8Array([7, 7, 7]), "image/png") },
          submitter: UserId.make(uuid7()),
          policyVersionId: stubPolicyVersion.policyVersionId,
        } as never,
      });
      const { stored } = yield* r.append({ event: intakeChecked(jobId) });
      const trace = yield* outbox.export("trace", { userId: UserId.make(uuid7()), role: "operator" }, { jobId });
      assert.deepStrictEqual(
        trace.entries.map((entry) => entry.event),
        ["JobReceived", "IntakeChecked"],
      );
      assert.strictEqual(trace.entries[1]?.eventId, stored.id);
    }).pipe(Effect.provide(services)),
  );
});
