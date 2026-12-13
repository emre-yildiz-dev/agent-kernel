/**
 * The `updates` export (story 25, REQ-529, REQ-530, AD-16, AD-20), against a fresh database with the stub pack: each
 * role hears only what its own exports may show. Notices are built from Record's own notification payloads, the way
 * the server's stream builds them.
 *
 * - an employee hears what its exports show of its own jobs (received, decided, handed off), never a step, a verdict,
 *   a reversal or a proposal, nothing of another's job, a queue draw or another's question;
 * - finance hears a queue draw, a precedent proposal (by event id only) and its own verdict, never a decision, a
 *   reversal, a step, a review, a committed precedent or another judge's verdict;
 * - an operator hears every event.
 */
import { assert, layer } from "@effect/vitest";
import type { Principal } from "@kernel/domain/api/session";
import { eventsOf } from "@kernel/domain/events/index";
import { EventId, JobId, QuestionId, UserId } from "@kernel/domain/ids";
import { WorkingDay } from "@kernel/domain/vocabulary";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Outbox } from "@kernel/kernel/outbox/Outbox";
import { type Announced, hearsOf } from "@kernel/kernel/outbox/updates";
import { packLayer } from "@kernel/kernel/pack";
import type { PackEvent } from "@kernel/kernel/record/projection";
import { noticePayload, Record, recordOf } from "@kernel/kernel/record/Record";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { Effect, Exit, Layer } from "effect";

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

const uuid7 = (): string => Bun.randomUUIDv7();
const record = recordOf<typeof stubPack>();

const services = Outbox.layer.pipe(
  Layer.provideMerge(Record.layer),
  Layer.provideMerge(Layer.mergeAll(Calendar.fixed(WorkingDay.make(2)), packLayer(stubPack))),
);

const principal = (role: Principal["role"]): Principal => ({ userId: UserId.make(uuid7()), role });

/** Appends each event and returns the notification payload Record sent for it, by a name. */
const appendAll = (events: { readonly [name: string]: StubEvent }) =>
  Effect.gen(function* () {
    const r = yield* record;
    const payloads: { [name: string]: string } = {};
    for (const [name, event] of Object.entries(events)) {
      const { stored } = yield* r.append({ event });
      payloads[name] = noticePayload(stored);
    }
    return payloads;
  });

/** The names of the events `p` hears of, in order, with the tag of every refusal. */
const heardBy = (p: Principal, payloads: { readonly [name: string]: string }) =>
  Effect.gen(function* () {
    const outbox = yield* Outbox;
    const heard: Array<string> = [];
    for (const [name, payload] of Object.entries(payloads)) {
      const exit = yield* Effect.exit(outbox.export("updates", p, payload));
      if (Exit.isSuccess(exit)) {
        assert.strictEqual(exit.value._tag, "updates");
        assert.strictEqual(exit.value.eventId, JSON.parse(payload).eventId);
        heard.push(name);
      } else {
        assert.include(String(exit.cause), "NotVisible", name);
      }
    }
    return heard;
  });

/** Every event type of the pack today: a run event is a union with one member per identity. */
const eventTypes = (): ReadonlyArray<string> =>
  eventsOf(stubPack).map((schema) => {
    const member = ("members" in schema ? schema.members[0] : schema) as unknown as {
      readonly fields: { readonly _tag: { readonly schema: { readonly literal: string } } };
    };
    return member.fields._tag.schema.literal;
  });

/** The event types an employee hears of, for its own job only (REQ-529; `agent-patterns/http-api.md`). */
const EMPLOYEE_HEARS = ["JobReceived", "DecisionIssued", "HandedOff"];

layer(freshDatabaseLayer("outbox_updates"), { timeout: 120_000 })("The updates export (story 25)", (it) => {
  it.effect("REQ-529, REQ-530: each role hears only what its own exports may show", () =>
    Effect.gen(function* () {
      const r = yield* record;
      const employee = principal("employee");
      const other = principal("employee");
      const finance = principal("finance");
      const otherJudge = principal("finance");
      const operator = principal("operator");
      const own = JobId.make(uuid7());
      const theirs = JobId.make(uuid7());
      const proposalId = uuid7();
      const reviewId = uuid7();
      const imageId = yield* r.storeImage(new Uint8Array([9, 9, 9]), "image/png");
      const received = (jobId: JobId, submitter: Principal): StubEvent => ({
        _tag: "JobReceived",
        jobId,
        item: { title: "a book", imageId },
        submitter: submitter.userId,
        policyVersionId: stubPolicyVersion.policyVersionId,
      });

      const payloads = yield* appendAll({
        ownReceived: received(own, employee),
        theirsReceived: received(theirs, other),
        ownStep: { _tag: "IntakeChecked", jobId: own, probability: 0.9, threshold: 0.5, passed: true },
        ownDecision: {
          _tag: "DecisionIssued",
          jobId: own,
          outcome: "yes",
          reason: "Rule r1 covers books.",
          provisional: true,
          by: { _tag: "Rule", rule: "r1" },
        },
        drawn: {
          _tag: "QueueDrawn",
          ...DRAW_EXTRAS,
          workingDay: nextDrawDay(),
          items: [{ jobId: own, stratum: "solo" }],
        },
        closed: { _tag: "DayClosed", workingDay: 1, attempt: 1 },
        // Proposed from a job that sits in finance's queue, unjudged.
        proposal: {
          _tag: "PrecedentProposed",
          proposalId,
          jobId: own,
          runId: uuid7(),
          kind: "special/r1",
          precedent: { policyRef: "r1", ruling: "Books are covered." },
        },
        review: {
          _tag: "ReviewRecorded",
          reviewId,
          subject: { _tag: "Precedent", proposalId },
          producer: { _tag: "Run", runId: uuid7() },
          reviewer: { _tag: "User", userId: otherJudge.userId },
          approve: true,
        },
        committed: {
          _tag: "PrecedentCommitted",
          precedentId: uuid7(),
          proposalId,
          reviewId,
          kind: "special/r1",
          memoryVersionId: uuid7(),
        },
        reversal: { _tag: "DecisionReversed", jobId: own, issued: "yes", judged: "no" },
        ownVerdict: { _tag: "VerdictReceived", jobId: own, judge: finance.userId, verdict: "no", form: { note: "" } },
        otherVerdict: {
          _tag: "VerdictReceived",
          jobId: theirs,
          judge: otherJudge.userId,
          verdict: "yes",
          form: { note: "" },
        },
        question: {
          _tag: "QuestionReceived",
          questionId: QuestionId.make(uuid7()),
          asker: other.userId,
          role: "employee",
          text: "How many books?",
        },
      } as unknown as { readonly [name: string]: StubEvent });

      assert.deepStrictEqual(yield* heardBy(employee, payloads), ["ownReceived", "ownDecision"]);
      assert.deepStrictEqual(yield* heardBy(finance, payloads), ["drawn", "closed", "proposal", "ownVerdict"]);
      assert.deepStrictEqual(yield* heardBy(otherJudge, payloads), ["drawn", "closed", "proposal", "otherVerdict"]);
      // REQ-530: finance hears that a precedent awaits its review by the event's id only, never by the queued job.
      const outbox = yield* Outbox;
      const proposed = yield* outbox.export("updates", finance, payloads.proposal);
      assert.deepStrictEqual(proposed, { _tag: "updates", eventId: JSON.parse(payloads.proposal ?? "").eventId });
      // The operator hears the same event with its job.
      const seen = yield* outbox.export("updates", operator, payloads.proposal);
      assert.deepStrictEqual(seen.subject, { _tag: "Job", jobId: own });
      assert.deepStrictEqual(yield* heardBy(operator, payloads), Object.keys(payloads));
    }).pipe(Effect.provide(services)),
  );

  it.effect("story 69: an employee hears its own question's events, with the question; nobody else's", () =>
    Effect.gen(function* () {
      const asker = principal("employee");
      const other = principal("employee");
      const finance = principal("finance");
      const operator = principal("operator");
      const mine = QuestionId.make(uuid7());
      const refused = QuestionId.make(uuid7());
      const theirs = QuestionId.make(uuid7());
      const received = (questionId: QuestionId, p: Principal): StubEvent =>
        ({ _tag: "QuestionReceived", questionId, asker: p.userId, role: "employee", text: "How many books?" }) as never;
      const payloads = yield* appendAll({
        ownReceived: received(mine, asker),
        ownAnswer: {
          _tag: "AnswerRecorded",
          questionId: mine,
          query: { _tag: "jobs", filters: {}, rowCap: 50 },
          rows: [],
          rowIds: [],
          figures: [],
        },
        refusedReceived: received(refused, asker),
        ownRefusal: { _tag: "QuestionRefused", questionId: refused, refusal: "QuestionNoQueryFits" },
        theirsReceived: received(theirs, other),
        theirsRefusal: { _tag: "QuestionRefused", questionId: theirs, refusal: "QuestionOutsideCatalogue" },
      } as unknown as { readonly [name: string]: StubEvent });

      assert.deepStrictEqual(yield* heardBy(asker, payloads), [
        "ownReceived",
        "ownAnswer",
        "refusedReceived",
        "ownRefusal",
      ]);
      assert.deepStrictEqual(yield* heardBy(other, payloads), ["theirsReceived", "theirsRefusal"]);
      assert.deepStrictEqual(yield* heardBy(finance, payloads), []);
      assert.deepStrictEqual(yield* heardBy(operator, payloads), Object.keys(payloads));
      const outbox = yield* Outbox;
      const answered = yield* outbox.export("updates", asker, payloads.ownAnswer);
      assert.deepStrictEqual(answered.subject, { _tag: "Question", questionId: mine });
    }).pipe(Effect.provide(services)),
  );

  it.effect("a notice carries the event's id and its subject only", () =>
    Effect.gen(function* () {
      const outbox = yield* Outbox;
      const operator = principal("operator");
      const jobId = JobId.make(uuid7());
      const questionId = QuestionId.make(uuid7());
      const payloads = yield* appendAll({
        step: { _tag: "IntakeChecked", jobId, probability: 0.9, threshold: 0.5, passed: true },
        drawn: {
          _tag: "QueueDrawn",
          ...DRAW_EXTRAS,
          workingDay: nextDrawDay(),
          items: [{ jobId, stratum: "solo" }],
        },
        question: { _tag: "QuestionReceived", questionId, asker: operator.userId, role: "operator", text: "Why?" },
      } as { readonly [name: string]: StubEvent });
      const step = yield* outbox.export("updates", operator, payloads.step);
      assert.deepStrictEqual(step, {
        _tag: "updates",
        eventId: JSON.parse(payloads.step ?? "").eventId,
        subject: { _tag: "Job", jobId },
      });
      const drawn = yield* outbox.export("updates", operator, payloads.drawn);
      assert.deepStrictEqual(Object.keys(drawn).sort(), ["_tag", "eventId"]);
      const question = yield* outbox.export("updates", operator, payloads.question);
      assert.deepStrictEqual(question.subject, { _tag: "Question", questionId });
    }).pipe(Effect.provide(services)),
  );

  it.effect("a payload that does not decode, or names no stored event, is NotVisible to every role", () =>
    Effect.gen(function* () {
      const outbox = yield* Outbox;
      for (const payload of [
        "",
        "not json",
        "{}",
        JSON.stringify({ eventId: "x" }),
        JSON.stringify({ eventId: uuid7() }),
      ]) {
        const error = yield* Effect.flip(outbox.export("updates", principal("operator"), payload));
        assert.strictEqual(error._tag, "NotVisible", payload);
      }
    }).pipe(Effect.provide(services)),
  );
  it.effect(
    "REQ-529, per event type: an employee hears exactly the three types its exports show, of its own job only",
    () =>
      Effect.gen(function* () {
        const r = yield* record;
        const employee = principal("employee");
        const other = principal("employee");
        const own = JobId.make(uuid7());
        const theirs = JobId.make(uuid7());
        const imageId = yield* r.storeImage(new Uint8Array([7, 7, 7]), "image/png");
        for (const [jobId, submitter] of [
          [own, employee],
          [theirs, other],
        ] as const) {
          yield* r.append({
            event: {
              _tag: "JobReceived",
              jobId,
              item: { title: "a book", imageId },
              submitter: submitter.userId,
              policyVersionId: stubPolicyVersion.policyVersionId,
            },
          });
        }
        const types = eventTypes();
        assert.isAbove(types.length, 20);
        for (const type of EMPLOYEE_HEARS) assert.include(types, type);
        for (const type of types) {
          const about = (jobId: JobId): Announced => ({ id: EventId.make(uuid7()), type, jobId, payload: { jobId } });
          const ownHeard = yield* hearsOf(about(own), employee);
          assert.strictEqual(ownHeard, EMPLOYEE_HEARS.includes(type) ? "with-subject" : "no", `own ${type}`);
          assert.strictEqual(yield* hearsOf(about(theirs), employee), "no", `another's ${type}`);
          assert.strictEqual(
            yield* hearsOf({ id: EventId.make(uuid7()), type, jobId: null, payload: {} }, employee),
            "no",
            `no job ${type}`,
          );
        }
      }).pipe(Effect.provide(services)),
  );
});
