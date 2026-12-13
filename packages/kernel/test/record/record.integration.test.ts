/**
 * Record against a fresh database, with the stub pack and a fixed Calendar (story 13): every row of the plan's I/O
 * matrix. The record refuses DELETE, so every count is scoped by its own job, execution or image id.
 */
import { createHash } from "node:crypto";
import { assert, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { jobs } from "@kernel/db/schema/projection";
import { events, images } from "@kernel/db/schema/record";
import { CallId, ImageId, JobId, RunId, UserId } from "@kernel/domain/ids";
import { Kind, WorkingDay } from "@kernel/domain/vocabulary";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { packLayer } from "@kernel/kernel/pack";
import { EventRefused, RecordUnavailable } from "@kernel/kernel/record/errors";
import { jobsProjection } from "@kernel/kernel/record/jobs";
import type { PackEvent, Projection } from "@kernel/kernel/record/projection";
import { projections } from "@kernel/kernel/record/projections";
import { makeRecord, Record, recordOf } from "@kernel/kernel/record/Record";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { stubBundleVersion, stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { asc, eq, sql } from "drizzle-orm";
import { DateTime, Effect, Layer, Option, Ref } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";

type StubEvent = PackEvent<typeof stubPack>;

const uuid7 = (): string => Bun.randomUUIDv7();
const newJobId = () => JobId.make(uuid7());
const sha256Hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const someImageId = ImageId.make(sha256Hex(new Uint8Array([1, 2, 3])));
const submitter = UserId.make(uuid7());

/** Record over a projection list on a fixed working day, with the stub pack. `Db` comes from the file's layer. */
const recordLayer = (day: number, list: ReadonlyArray<Projection> = projections, pack = stubPack) =>
  Layer.effect(Record, makeRecord(list)).pipe(
    Layer.provide(Layer.mergeAll(Calendar.fixed(WorkingDay.make(day)), packLayer(pack))),
  );

const record = recordOf<typeof stubPack>();

const jobReceived = (jobId: JobId, title = "a book"): StubEvent => ({
  _tag: "JobReceived",
  jobId,
  item: { title, imageId: someImageId },
  submitter,
  policyVersionId: stubPolicyVersion.policyVersionId,
});

const eventRowsOfJob = (jobId: JobId) =>
  Effect.gen(function* () {
    const db = yield* Db;
    return yield* db.select().from(events).where(eq(events.jobId, jobId)).orderBy(asc(events.position));
  });

const jobRows = (jobId: JobId) =>
  Effect.gen(function* () {
    const db = yield* Db;
    return yield* db.select().from(jobs).where(eq(jobs.jobId, jobId));
  });

/** A projection that counts what it is handed. */
const countingProjection = (count: Ref.Ref<number>): Projection => ({
  name: "counting",
  apply: () => Ref.update(count, (n) => n + 1),
  clear: Effect.void,
});

layer(freshDatabaseLayer("record_append"), { timeout: 120_000 })("Record.append", (it) => {
  it.effect("REQ-368: refuses pack content its Schema fails, and stores nothing", () =>
    Effect.gen(function* () {
      const jobId = newJobId();
      const r = yield* record;
      const error = yield* Effect.flip(
        r.append({ event: jobReceived(jobId, ""), key: { executionId: uuid7(), stepName: "entry" } }),
      );
      assert.instanceOf(error, EventRefused);
      assert.deepStrictEqual(Object.keys(error), ["_tag"]);
      assert.strictEqual((yield* eventRowsOfJob(jobId)).length, 0);
      assert.strictEqual((yield* jobRows(jobId)).length, 0);
    }).pipe(Effect.provide(recordLayer(1))),
  );

  it.effect("REQ-083: stamps the Calendar's working day and the real UTC time at append", () =>
    Effect.gen(function* () {
      const jobId = newJobId();
      const r = yield* record;
      const before = Date.now();
      // The real clock, as in production: `it.effect` runs on the TestClock.
      const { stored, appended } = yield* TestClock.withLive(r.append({ event: jobReceived(jobId) }));
      const after = Date.now();
      assert.isTrue(appended);
      const [row] = yield* eventRowsOfJob(jobId);
      assert.strictEqual(row?.workingDay, 7);
      const at = row?.recordedAt.getTime() ?? 0;
      assert.isTrue(at >= before && at <= after, "recorded_at within the test's window");
      assert.strictEqual(stored.workingDay, 7);
      assert.strictEqual(DateTime.toEpochMillis(stored.recordedAt), at);
      // The payload is a JSON object with its tag, not a JSON string.
      const db = yield* Db;
      const [shape] = yield* db
        .select({ kind: sql<string>`jsonb_typeof(${events.payload})`, tag: sql<string>`${events.payload}->>'_tag'` })
        .from(events)
        .where(eq(events.jobId, jobId));
      assert.deepStrictEqual(shape, { kind: "object", tag: "JobReceived" });
      const [job] = yield* jobRows(jobId);
      assert.strictEqual(job?.receivedDay, 7);
      assert.strictEqual(job?.status, "open");
      assert.strictEqual(job?.imageId, someImageId);
    }).pipe(Effect.provide(recordLayer(7))),
  );

  it.effect("REQ-084: a logical repeat stores nothing, applies nothing and returns the first event", () =>
    Effect.gen(function* () {
      const count = yield* Ref.make(0);
      const jobId = newJobId();
      const key = { executionId: uuid7(), stepName: "entry" };
      const appendTwice = Effect.gen(function* () {
        const r = yield* record;
        const first = yield* r.append({ event: jobReceived(jobId, "first"), key });
        const second = yield* r.append({ event: jobReceived(jobId, "second"), key });
        return { first, second };
      }).pipe(Effect.provide(recordLayer(2, [jobsProjection, countingProjection(count)])));
      const { first, second } = yield* appendTwice;
      assert.isTrue(first.appended);
      assert.isFalse(second.appended);
      assert.strictEqual(second.stored.id, first.stored.id);
      assert.strictEqual(second.stored.position, first.stored.position);
      assert.deepStrictEqual(second.stored.event, first.stored.event);
      const event = second.stored.event;
      assert.strictEqual(event._tag === "JobReceived" ? event.item.title : undefined, "first");
      assert.strictEqual((yield* eventRowsOfJob(jobId)).length, 1);
      assert.strictEqual(yield* Ref.get(count), 1);
      assert.strictEqual((yield* jobRows(jobId)).length, 1);
    }),
  );

  it.effect("REQ-084: two fibers appending the same key store one row and get the same event, 20 rounds", () =>
    Effect.gen(function* () {
      const r = yield* record;
      for (let round = 0; round < 20; round++) {
        const jobId = newJobId();
        const key = { executionId: uuid7(), stepName: "entry" };
        const [a, b] = yield* Effect.all(
          [r.append({ event: jobReceived(jobId, "one"), key }), r.append({ event: jobReceived(jobId, "two"), key })],
          { concurrency: 2 },
        );
        assert.strictEqual(a.stored.id, b.stored.id, `round ${round}`);
        assert.strictEqual([a.appended, b.appended].filter(Boolean).length, 1, `round ${round}`);
        assert.strictEqual((yield* eventRowsOfJob(jobId)).length, 1, `round ${round}`);
        assert.strictEqual((yield* jobRows(jobId)).length, 1, `round ${round}`);
      }
    }).pipe(Effect.provide(recordLayer(3))),
  );

  it.effect("REQ-085: two call events of one step with two call ids are both stored", () =>
    Effect.gen(function* () {
      const r = yield* record;
      const jobId = newJobId();
      const key = { executionId: uuid7(), stepName: "intake" };
      const call = (callId: CallId): StubEvent => ({
        _tag: "ModelCallStarted",
        callId,
        subject: { _tag: "Job", jobId },
        step: "intake",
        purpose: "live",
        model: { provider: "scripted", modelId: "stub-scoring" },
        scoring: true,
      });
      const callA = CallId.make(uuid7());
      const callB = CallId.make(uuid7());
      const a = yield* r.append({ event: call(callA), key });
      const b = yield* r.append({ event: call(callB), key });
      assert.isTrue(a.appended);
      assert.isTrue(b.appended);
      assert.notStrictEqual(a.stored.id, b.stored.id);
      const rows = yield* eventRowsOfJob(jobId);
      assert.deepStrictEqual(
        rows.map((row) => [row.callId, row.executionId, row.stepName]),
        [
          [callA, key.executionId, "intake"],
          [callB, key.executionId, "intake"],
        ],
      );
      // A repeat of a call id is a repeat: nothing is stored.
      const again = yield* r.append({ event: call(callA), key });
      assert.isFalse(again.appended);
      assert.strictEqual(again.stored.id, a.stored.id);
      assert.strictEqual((yield* eventRowsOfJob(jobId)).length, 2);
    }).pipe(Effect.provide(recordLayer(4))),
  );

  it.effect("refuses a JobReceived whose item names no image, and stores nothing", () =>
    Effect.gen(function* () {
      const jobId = newJobId();
      const r = yield* record;
      const error = yield* Effect.flip(
        r.append({ event: jobReceived(jobId), key: { executionId: uuid7(), stepName: "entry" } }),
      );
      assert.instanceOf(error, EventRefused);
      assert.strictEqual((yield* eventRowsOfJob(jobId)).length, 0);
      assert.strictEqual((yield* jobRows(jobId)).length, 0);
    }).pipe(Effect.provide(recordLayer(1, projections, { ...stubPack, recordImages: () => [] }))),
  );

  it.effect("an explicit job id wins, and a call event without one names the job of its envelope", () =>
    Effect.gen(function* () {
      const r = yield* record;
      const jobId = newJobId();
      const { stored } = yield* r.append({
        event: { _tag: "ModelCallFailed", callId: CallId.make(uuid7()), purpose: "live", failure: "timeout" },
        jobId,
      });
      assert.strictEqual(stored.jobId, jobId);
      assert.strictEqual((yield* eventRowsOfJob(jobId)).length, 1);

      // The envelope's job id wins over the event's own.
      const own = newJobId();
      const envelope = newJobId();
      const handed = yield* r.append({
        event: { _tag: "HandedOff", jobId: own, trigger: { _tag: "Watchdog" } },
        jobId: envelope,
      });
      assert.strictEqual(handed.stored.jobId, envelope);
      assert.strictEqual((yield* eventRowsOfJob(envelope)).length, 1);
      assert.strictEqual((yield* eventRowsOfJob(own)).length, 0);

      // With no envelope job id, a call event names the job of its subject.
      const subjectJob = newJobId();
      const started = yield* r.append({
        event: {
          _tag: "ModelCallStarted",
          callId: CallId.make(uuid7()),
          subject: { _tag: "Job", jobId: subjectJob },
          step: "intake",
          purpose: "live",
          model: { provider: "scripted", modelId: "stub-scoring" },
          scoring: true,
        },
      });
      assert.strictEqual(started.stored.jobId, subjectJob);
      assert.strictEqual((yield* eventRowsOfJob(subjectJob)).length, 1);
    }).pipe(Effect.provide(recordLayer(4))),
  );
});

layer(freshDatabaseLayer("record_images"), { timeout: 120_000 })("Record images", (it) => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 7]);

  it.effect("REQ-087, REQ-351: the same bytes stored twice are one row under their SHA-256, read back unchanged", () =>
    Effect.gen(function* () {
      const r = yield* record;
      const first = yield* r.storeImage(png, "image/png");
      const second = yield* r.storeImage(png, "image/png");
      assert.strictEqual(first, sha256Hex(png));
      assert.match(first, /^[0-9a-f]{64}$/);
      assert.strictEqual(second, first);
      const db = yield* Db;
      const rows = yield* db.select({ id: images.id }).from(images).where(eq(images.id, first));
      assert.strictEqual(rows.length, 1);
      const read = yield* r.readImage(first);
      assert.isTrue(Option.isSome(read));
      if (Option.isSome(read)) {
        assert.strictEqual(read.value.mediaType, "image/png");
        assert.strictEqual(Object.getPrototypeOf(read.value.bytes), Uint8Array.prototype);
        assert.deepStrictEqual(read.value.bytes, png);
      }
    }).pipe(Effect.provide(recordLayer(1))),
  );

  it.effect("REQ-351: an unknown image id reads as none", () =>
    Effect.gen(function* () {
      const r = yield* record;
      const read = yield* r.readImage(ImageId.make(sha256Hex(new Uint8Array([9, 9, 9]))));
      assert.isTrue(Option.isNone(read));
    }).pipe(Effect.provide(recordLayer(1))),
  );
});

layer(freshDatabaseLayer("record_failed_projection"), { timeout: 120_000 })("Record, a failing projection", (it) => {
  it.effect("REQ-082: a projection write that fails leaves neither the event nor a jobs row", () =>
    Effect.gen(function* () {
      const sqlClient = yield* SqlClient;
      const r = yield* record;
      const jobId = newJobId();
      const key = { executionId: uuid7(), stepName: "entry" };
      yield* sqlClient.unsafe(
        "CREATE FUNCTION projection.refuse_job() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$",
      );
      yield* sqlClient.unsafe(
        "CREATE TRIGGER refuse_job BEFORE INSERT ON projection.jobs FOR EACH ROW EXECUTE FUNCTION projection.refuse_job()",
      );
      const dropTrigger = Effect.orDie(
        Effect.andThen(
          sqlClient.unsafe("DROP TRIGGER IF EXISTS refuse_job ON projection.jobs"),
          sqlClient.unsafe("DROP FUNCTION IF EXISTS projection.refuse_job()"),
        ),
      );
      yield* Effect.gen(function* () {
        const error = yield* Effect.flip(r.append({ event: jobReceived(jobId), key }));
        assert.instanceOf(error, RecordUnavailable);
        assert.deepStrictEqual(Object.keys(error), ["_tag"]);
        assert.strictEqual((yield* eventRowsOfJob(jobId)).length, 0);
        assert.strictEqual((yield* jobRows(jobId)).length, 0);
      }).pipe(Effect.ensuring(dropTrigger));

      // Control: the same append succeeds once the trigger is gone.
      const { appended } = yield* r.append({ event: jobReceived(jobId), key });
      assert.isTrue(appended);
      assert.strictEqual((yield* eventRowsOfJob(jobId)).length, 1);
      assert.strictEqual((yield* jobRows(jobId)).length, 1);
    }).pipe(Effect.provide(recordLayer(1))),
  );
});

layer(freshDatabaseLayer("record_rebuild"), { timeout: 120_000 })("Record.rebuild", (it) => {
  it.effect("REQ-086: the rebuilt jobs rows equal the rows append stored", () =>
    Effect.gen(function* () {
      const decided = newJobId();
      const handedOff = newJobId();
      const byRule = newJobId();
      const runId = RunId.make(uuid7());

      const appendWalk = Effect.gen(function* () {
        const r = yield* record;
        const walk: ReadonlyArray<StubEvent> = [
          jobReceived(decided),
          jobReceived(handedOff),
          {
            _tag: "KindDerived",
            jobId: decided,
            kind: Kind.make("plain/r1"),
            basis: { category: "plain", rule: "r1" },
          },
          {
            _tag: "LevelChosen",
            jobId: decided,
            level: "student",
            earned: false,
            triggers: [],
            shadow: false,
            bundleVersionId: stubBundleVersion.bundleVersionId,
          },
          { _tag: "KindDerived", jobId: handedOff, basis: { category: "plain" } },
          {
            _tag: "DecisionIssued",
            jobId: decided,
            outcome: "yes",
            reason: "rule r1",
            provisional: true,
            by: { _tag: "Run", runId, level: "teacher" },
          },
          { _tag: "HandedOff", jobId: handedOff, trigger: { _tag: "Watchdog" } },
          jobReceived(byRule),
          {
            _tag: "LevelChosen",
            jobId: byRule,
            level: "student",
            earned: true,
            triggers: [],
            shadow: false,
            bundleVersionId: stubBundleVersion.bundleVersionId,
          },
          {
            _tag: "DecisionIssued",
            jobId: byRule,
            outcome: "no",
            reason: "duplicate",
            provisional: true,
            by: { _tag: "Rule", rule: "duplicate" },
          },
        ];
        for (const event of walk) yield* r.append({ event });
        return yield* r.eventsOfJob(decided);
      }).pipe(Effect.provide(recordLayer(5)));

      const ofDecided = yield* appendWalk;
      assert.deepStrictEqual(
        ofDecided.map((stored) => stored.type),
        ["JobReceived", "KindDerived", "LevelChosen", "DecisionIssued"],
      );
      assert.deepStrictEqual(
        ofDecided.map((stored) => stored.event._tag),
        ["JobReceived", "KindDerived", "LevelChosen", "DecisionIssued"],
      );

      const db = yield* Db;
      const snapshot = yield* db.select().from(jobs).orderBy(asc(jobs.jobId));
      assert.strictEqual(snapshot.length, 3);
      const byId = new Map(snapshot.map((row) => [row.jobId, row]));
      assert.deepStrictEqual(
        { ...byId.get(decided) },
        {
          jobId: decided,
          submitterId: submitter,
          imageId: someImageId,
          receivedDay: 5,
          status: "decided",
          kind: "plain/r1",
          level: "teacher",
          decision: "yes",
          decidedDay: 5,
          lastPosition: ofDecided[3]?.position,
        },
      );
      assert.strictEqual(byId.get(handedOff)?.status, "handed-off");
      assert.strictEqual(byId.get(handedOff)?.kind, null);
      // A decision by a rule keeps the level that LevelChosen set.
      assert.strictEqual(byId.get(byRule)?.status, "decided");
      assert.strictEqual(byId.get(byRule)?.decision, "no");
      assert.strictEqual(byId.get(byRule)?.level, "student");

      // Corrupt the stored rows, then rebuild under another working day: a rebuild that does nothing fails here.
      const sqlClient = yield* SqlClient;
      yield* sqlClient.unsafe(
        "UPDATE projection.jobs SET status = 'corrupt', received_day = 99, level = NULL, last_position = 0",
      );
      yield* sqlClient.unsafe(
        "INSERT INTO projection.jobs (job_id, submitter_id, image_id, received_day, status, last_position) VALUES ($1, $1, 'x', 1, 'open', 0)",
        [uuid7()],
      );

      yield* Record.use((r) => r.rebuild).pipe(Effect.provide(recordLayer(9)));
      const rebuilt = yield* db.select().from(jobs).orderBy(asc(jobs.jobId));
      assert.deepStrictEqual(rebuilt, snapshot);
    }),
  );
});
