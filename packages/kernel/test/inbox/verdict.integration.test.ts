/**
 * A finance verdict through the Inbox against a fresh database (story 40): every row of the plan's I/O matrix
 * (REQ-169, REQ-170, INV-17, INV-3), the judged pool's read by kind, window and `asOf`, its rebuild, and the pool
 * compared with story 37's rule over the whole record. The stub pack: its walk decides "yes" with kind `special/r1`,
 * and its counted error is issued "no", judged "yes". No code draws a queue yet (story 39), so each test appends the
 * `QueueDrawn` that names its jobs. The record refuses DELETE: the database is shared by every test of the file, so
 * each assertion is scoped by its own job or kind.
 */
import { expect, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { judgedPool as judgedPoolTable } from "@kernel/db/schema/projection";
import { events } from "@kernel/db/schema/record";
import { JobId, RunId } from "@kernel/domain/ids";
import { Kind, WorkingDay } from "@kernel/domain/vocabulary";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Inbox } from "@kernel/kernel/inbox/Inbox";
import { acceptVerdict } from "@kernel/kernel/inbox/verdict";
import { packLayer } from "@kernel/kernel/pack";
import { RecordUnavailable } from "@kernel/kernel/record/errors";
import { judgedPoolOf } from "@kernel/kernel/record/judgedPool";
import type { PackEvent } from "@kernel/kernel/record/projection";
import { projections } from "@kernel/kernel/record/projections";
import { makeRecord, Record, recordOf } from "@kernel/kernel/record/Record";
import { judgedPool } from "@kernel/kernel/rules/judgedPool";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { asc, count } from "drizzle-orm";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { receive, storedOfJob, uuid7, walkEnd } from "../workflows/support.js";
import { syntheticPng } from "./fixtures.js";
import { envFor, principalOf, submit, walk } from "./support.js";

type StubEvent = PackEvent<typeof stubPack>;

const special = Kind.make("special/r1");
const newJobId = () => JobId.make(uuid7());
const record = recordOf<typeof stubPack>();

/** Record on another working day, over the default projections; `Db` comes from the file's layer. */
const recordOn = (day: number) =>
  Layer.effect(Record, makeRecord(projections)).pipe(
    Layer.provide(Layer.mergeAll(Calendar.fixed(WorkingDay.make(day)), packLayer(stubPack))),
  );

/** Rows in `record.events`. */
const eventCount = Effect.gen(function* () {
  const db = yield* Db;
  const [rows] = yield* db.select({ n: count() }).from(events);
  return rows?.n ?? -1;
});

/** The next drawn day: one `QueueDrawn` per working day, as `day-close@1` records it (story 39's queue projection). */
let drawnDay = 100;

/** Appends the `QueueDrawn` that names `jobIds`, as story 39's draw does, on a working day of its own. */
const queued = (...jobIds: ReadonlyArray<JobId>) =>
  Effect.gen(function* () {
    const r = yield* record;
    drawnDay += 1;
    yield* r.append({
      event: {
        _tag: "QueueDrawn",
        workingDay: WorkingDay.make(drawnDay),
        items: jobIds.map((jobId) => ({ jobId, stratum: "solo" as const })),
        excess: 0,
        inputs: {
          queueCapacity: 90,
          mixedInPercent: 25,
          burnIn: { steps: [], thenPercent: 5 },
          goldenSet: [],
          kindsBeingEarned: [],
          earnedKinds: [],
          rates: [],
        },
        recordPosition: 0,
      },
    });
  });

const verdictMessage = (jobId: JobId, verdict: "yes" | "no", note = "judged from the image") => ({
  _tag: "FinanceVerdict",
  jobId,
  verdict,
  form: { note },
});

const judge = (message: unknown, role: "finance" | "operator" | "employee" = "finance") =>
  Effect.gen(function* () {
    const inbox = yield* Inbox;
    const principal = principalOf(role);
    const accepted = yield* inbox.accept(message, principal);
    return { accepted, principal };
  });

const refusal = (message: unknown, role: "finance" | "operator" | "employee" = "finance") =>
  Effect.gen(function* () {
    const inbox = yield* Inbox;
    return (yield* Effect.flip(inbox.accept(message, principalOf(role))))._tag;
  });

const typesOf = (jobId: JobId) => Effect.map(storedOfJob(jobId), (stored) => stored.map((s) => s.type));

/** The pool row of one job, read through `judgedPoolOf` over a wide window. */
const poolRowOf = (jobId: JobId, kind: Kind = special, asOf = 3) =>
  Effect.map(judgedPoolOf({ kind, windowDays: 126, asOf }), (rows) => rows.find((row) => row.jobId === jobId));

/** A job received through Record with a kind, and then a decision or a hand-off. */
const recordedJob = (kind: Kind, end: { readonly issued: "yes" | "no" } | "handed-off") =>
  Effect.gen(function* () {
    const jobId = newJobId();
    yield* receive({
      jobId,
      bytes: new TextEncoder().encode(`job ${jobId}`),
      item: (imageId) => ({ title: "A book", imageId }),
      policyVersionId: stubPolicyVersion.policyVersionId,
    });
    const r = yield* record;
    const tail: ReadonlyArray<StubEvent> = [
      { _tag: "KindDerived", jobId, kind, basis: { category: "special", rule: "r1" } },
      end === "handed-off"
        ? { _tag: "HandedOff", jobId, trigger: { _tag: "Watchdog" } }
        : {
            _tag: "DecisionIssued",
            jobId,
            outcome: end.issued,
            reason: "rule r1",
            provisional: true,
            by: { _tag: "Run", runId: RunId.make(uuid7()), level: "teacher" },
          },
    ];
    for (const event of tail) yield* r.append({ event });
    return jobId;
  });

/**
 * Judges, through the Inbox, four queued jobs of `kind`: issued yes judged yes, issued yes judged no, issued no judged
 * yes (the counted error), and a handed-off job judged with no issued decision. Returns their ids.
 */
const judgedSet = (kind: Kind) =>
  Effect.gen(function* () {
    const agree = yield* recordedJob(kind, { issued: "yes" });
    const reversed = yield* recordedJob(kind, { issued: "yes" });
    const counted = yield* recordedJob(kind, { issued: "no" });
    const handedOff = yield* recordedJob(kind, "handed-off");
    yield* queued(agree, reversed, counted, handedOff);
    yield* judge(verdictMessage(agree, "yes"));
    yield* judge(verdictMessage(reversed, "no"));
    yield* judge(verdictMessage(counted, "yes"));
    yield* judge(verdictMessage(handedOff, "no"));
    return [agree, reversed, counted, handedOff] as const;
  });

layer(freshDatabaseLayer("verdict_story40"), { timeout: 120_000 })("A finance verdict (story 40)", (it) => {
  it.effect("REQ-169, INV-17: a verdict on a decided job is recorded with the principal as judge; pool agree", () => {
    const bytes = syntheticPng(400, 300, 300);
    return Effect.gen(function* () {
      const jobId = yield* submit(bytes, principalOf("employee"));
      expect((yield* walkEnd(walk, jobId)).end).toBe("decided");
      yield* queued(jobId);

      // A judge named in the payload is not a field of the message: the decode drops it.
      const forged = { ...verdictMessage(jobId, "yes"), judge: uuid7() };
      const { accepted, principal } = yield* judge(forged);
      expect(accepted).toEqual({ jobId });

      const stored = yield* storedOfJob(jobId);
      const verdicts = stored.filter((s) => s.type === "VerdictReceived");
      expect(verdicts).toHaveLength(1);
      expect(verdicts[0]?.event).toEqual({
        _tag: "VerdictReceived",
        jobId,
        judge: principal.userId,
        verdict: "yes",
        form: { note: "judged from the image" },
      });
      expect(stored.map((s) => s.type)).not.toContain("DecisionReversed");
      expect(stored.filter((s) => s.type === "DecisionIssued")).toHaveLength(1);
      expect(yield* poolRowOf(jobId)).toEqual({
        jobId,
        kind: special,
        verdict: "yes",
        outcome: "agree",
        judgedDay: 3,
      });
    }).pipe(Effect.provide(envFor([bytes])));
  });

  it.effect("REQ-170: a disagreeing verdict appends DecisionReversed after it; the job is in its kind's pool", () => {
    const bytes = syntheticPng(401, 300, 300);
    return Effect.gen(function* () {
      const jobId = yield* submit(bytes, principalOf("employee"));
      expect((yield* walkEnd(walk, jobId)).end).toBe("decided");
      yield* queued(jobId);
      yield* judge(verdictMessage(jobId, "no"));

      const stored = yield* storedOfJob(jobId);
      expect(stored.slice(-2).map((s) => s.type)).toEqual(["VerdictReceived", "DecisionReversed"]);
      expect(stored.at(-1)?.event).toEqual({ _tag: "DecisionReversed", jobId, issued: "yes", judged: "no" });
      // A reversal is a correction, never a second outcome.
      expect(stored.filter((s) => s.type === "DecisionIssued")).toHaveLength(1);
      expect(yield* poolRowOf(jobId)).toEqual({
        jobId,
        kind: special,
        verdict: "no",
        outcome: "reversed",
        judgedDay: 3,
      });
    }).pipe(Effect.provide(envFor([bytes])));
  });

  it.effect("REQ-170: the pack's counted error (issued no, judged yes) is stored as counted-error", () =>
    Effect.gen(function* () {
      const jobId = yield* recordedJob(special, { issued: "no" });
      yield* queued(jobId);
      yield* judge(verdictMessage(jobId, "yes"));
      const stored = yield* storedOfJob(jobId);
      expect(stored.at(-1)?.event).toEqual({ _tag: "DecisionReversed", jobId, issued: "no", judged: "yes" });
      expect((yield* poolRowOf(jobId))?.outcome).toBe("counted-error");
    }).pipe(Effect.provide(envFor([]))),
  );

  it.effect("REQ-169: a queued job without an issued decision is judged, with no reversal and outcome null", () =>
    Effect.gen(function* () {
      const jobId = yield* recordedJob(special, "handed-off");
      yield* queued(jobId);
      const { accepted } = yield* judge(verdictMessage(jobId, "no"));
      expect(accepted).toEqual({ jobId });
      const types = yield* typesOf(jobId);
      expect(types.at(-1)).toBe("VerdictReceived");
      expect(types).not.toContain("DecisionReversed");
      expect(yield* poolRowOf(jobId)).toEqual({ jobId, kind: special, verdict: "no", outcome: null, judgedDay: 3 });
    }).pipe(Effect.provide(envFor([]))),
  );

  it.effect("a job outside the queue, an unknown job and a second verdict are refused; nothing is appended", () =>
    Effect.gen(function* () {
      const outside = yield* recordedJob(special, { issued: "yes" });
      const judged = yield* recordedJob(special, { issued: "yes" });
      const unknown = newJobId();
      // The unknown job is named in a queue draw too: without its JobReceived it is still refused.
      yield* queued(judged, unknown);
      yield* judge(verdictMessage(judged, "yes"));

      const before = yield* eventCount;
      expect(yield* refusal(verdictMessage(outside, "yes"))).toBe("VerdictRefused");
      expect(yield* refusal(verdictMessage(unknown, "yes"))).toBe("VerdictRefused");
      expect(yield* refusal(verdictMessage(newJobId(), "no"))).toBe("VerdictRefused");
      expect(yield* refusal(verdictMessage(judged, "no"))).toBe("VerdictRefused");
      expect(yield* eventCount).toBe(before);
      expect(yield* poolRowOf(outside)).toBeUndefined();
      expect((yield* poolRowOf(judged))?.verdict).toBe("yes");
    }).pipe(Effect.provide(envFor([]))),
  );

  it.effect("a failed DecisionReversed rolls the verdict back with it; a resend is then accepted", () =>
    Effect.gen(function* () {
      const jobId = yield* recordedJob(special, { issued: "yes" });
      yield* queued(jobId);
      const real = yield* Record;
      // Record as it is, except that the reversal's append fails after the verdict's append succeeded.
      const failing = Record.of({
        ...real,
        append: (input) =>
          (input.event as { readonly _tag: string })._tag === "DecisionReversed"
            ? Effect.fail(new RecordUnavailable())
            : real.append(input),
      });
      const failed = yield* Effect.flip(
        acceptVerdict(verdictMessage(jobId, "no") as never, {
          principal: principalOf("finance"),
          walk: walk.workflow,
        }).pipe(Effect.provideService(Record, failing)),
      );
      expect(failed._tag).toBe("RecordUnavailable");
      expect(yield* typesOf(jobId)).not.toContain("VerdictReceived");
      expect(yield* poolRowOf(jobId)).toBeUndefined();

      const { principal } = yield* judge(verdictMessage(jobId, "no"));
      const stored = yield* storedOfJob(jobId);
      expect(stored.map((s) => s.type).slice(-2)).toEqual(["VerdictReceived", "DecisionReversed"]);
      expect(stored.at(-2)?.event).toMatchObject({ judge: principal.userId, verdict: "no" });
      expect((yield* poolRowOf(jobId))?.outcome).toBe("reversed");
    }).pipe(Effect.provide(envFor([]))),
  );

  it.effect("an operator's verdict on a queued, decided job is refused by role; finance's is then accepted", () =>
    Effect.gen(function* () {
      const jobId = yield* recordedJob(special, { issued: "yes" });
      yield* queued(jobId);
      const typesBefore = yield* typesOf(jobId);
      const db = yield* Db;
      const poolBefore = yield* db.select().from(judgedPoolTable).orderBy(asc(judgedPoolTable.jobId));

      expect(yield* refusal(verdictMessage(jobId, "no"), "operator")).toBe("RoleRefused");
      expect(yield* typesOf(jobId)).toEqual(typesBefore);
      expect(yield* db.select().from(judgedPoolTable).orderBy(asc(judgedPoolTable.jobId))).toEqual(poolBefore);

      const { accepted, principal } = yield* judge(verdictMessage(jobId, "no"));
      expect(accepted).toEqual({ jobId });
      const stored = yield* storedOfJob(jobId);
      expect(stored.slice(-2).map((s) => s.type)).toEqual(["VerdictReceived", "DecisionReversed"]);
      expect(stored.at(-2)?.event).toMatchObject({ judge: principal.userId });
      expect((yield* poolRowOf(jobId))?.outcome).toBe("reversed");
    }).pipe(Effect.provide(envFor([]))),
  );

  it.effect("INV-3: an employee's verdict is refused by role, and nothing is appended", () =>
    Effect.gen(function* () {
      const jobId = yield* recordedJob(special, { issued: "yes" });
      yield* queued(jobId);
      const before = yield* eventCount;
      expect(yield* refusal(verdictMessage(jobId, "no"), "employee")).toBe("RoleRefused");
      expect(yield* eventCount).toBe(before);
      expect(yield* poolRowOf(jobId)).toBeUndefined();
    }).pipe(Effect.provide(envFor([]))),
  );

  it.effect("a judged job with no kind is left out of every pool, as the rule leaves it out", () =>
    Effect.gen(function* () {
      const jobId = newJobId();
      yield* receive({
        jobId,
        bytes: new TextEncoder().encode(`kindless ${jobId}`),
        item: (imageId) => ({ title: "A book", imageId }),
        policyVersionId: stubPolicyVersion.policyVersionId,
      });
      yield* queued(jobId);
      yield* judge(verdictMessage(jobId, "yes"));
      expect((yield* typesOf(jobId)).at(-1)).toBe("VerdictReceived");
      const db = yield* Db;
      const rows = yield* db.select().from(judgedPoolTable);
      expect(rows.map((row) => row.jobId)).not.toContain(jobId);
    }).pipe(Effect.provide(envFor([]))),
  );

  it.effect(
    "the pool read: by kind, in the window (asOf − window, asOf], newest day first, then newest verdict",
    () => {
      const windowed = Kind.make("plain/w1");
      return Effect.gen(function* () {
        const a = yield* recordedJob(windowed, { issued: "yes" });
        const b = yield* recordedJob(windowed, { issued: "yes" });
        const c = yield* recordedJob(windowed, { issued: "yes" });
        const d = yield* recordedJob(windowed, { issued: "yes" });
        yield* queued(a, b, c, d);
        // Verdicts on working days 2, 5, 5 and 9: the projection is fed by Record on each day.
        const verdictOn = (day: number, jobId: JobId) =>
          Effect.gen(function* () {
            const r = yield* record;
            yield* r.append({
              event: {
                _tag: "VerdictReceived",
                jobId,
                judge: principalOf("finance").userId,
                verdict: "yes",
                form: { note: "" },
              },
            });
          }).pipe(Effect.provide(recordOn(day)));
        yield* verdictOn(2, a);
        yield* verdictOn(5, c);
        yield* verdictOn(5, b);
        yield* verdictOn(9, d);

        const ids = (rows: ReadonlyArray<{ readonly jobId: JobId }>) => rows.map((row) => row.jobId);
        expect(ids(yield* judgedPoolOf({ kind: windowed, windowDays: 126, asOf: 9 }))).toEqual([d, b, c, a]);
        // Day 2 is the window's open end; day 9 is after asOf.
        expect(ids(yield* judgedPoolOf({ kind: windowed, windowDays: 4, asOf: 6 }))).toEqual([b, c]);
        expect(ids(yield* judgedPoolOf({ kind: windowed, windowDays: 5, asOf: 6 }))).toEqual([b, c, a]);
        expect(ids(yield* judgedPoolOf({ kind: windowed, windowDays: 126, asOf: 1 }))).toEqual([]);
        expect(ids(yield* judgedPoolOf({ kind: Kind.make("plain/none"), windowDays: 126, asOf: 9 }))).toEqual([]);
      }).pipe(Effect.provide(envFor([])));
    },
  );

  it.effect("the pool equals story 37's rule over the whole record, for every kind judged", () =>
    Effect.gen(function* () {
      const own = Kind.make("rule/k1");
      const ids = yield* judgedSet(own);
      const db = yield* Db;
      const rows = yield* db.select().from(events).orderBy(asc(events.position));
      const recorded = rows.map((row) => ({
        workingDay: row.workingDay,
        event: row.payload as { readonly _tag: string },
      }));
      const kinds = [...new Set((yield* db.select().from(judgedPoolTable)).map((row) => row.kind))].sort();
      expect(kinds).toContain(own);
      // The kind this test made holds its four jobs, each outcome once, the handed-off job's null.
      const ownPool = yield* judgedPoolOf({ kind: own, windowDays: 126, asOf: 3 });
      expect([...ownPool.map((row) => row.jobId)].sort()).toEqual([...ids].sort());
      expect(ownPool.map((row) => row.outcome).sort()).toEqual(["agree", "counted-error", "reversed", null].sort());
      for (const asOf of [3, 6, 9]) {
        for (const kind of kinds) {
          const query = { kind: Kind.make(kind), windowDays: 5, asOf };
          const fromRule = judgedPool(stubPack, recorded, query).map((entry) => ({
            jobId: entry.jobId,
            kind,
            verdict: entry.verdict,
            outcome:
              entry.outcome === undefined
                ? null
                : entry.outcome._tag === "Agree"
                  ? "agree"
                  : entry.outcome.counted
                    ? "counted-error"
                    : "reversed",
            judgedDay: entry.judgedDay,
          }));
          expect(yield* judgedPoolOf(query), `${kind} as of ${asOf}`).toEqual(fromRule);
        }
      }
    }).pipe(Effect.provide(envFor([]))),
  );

  it.effect("Record.rebuild: the judged pool holds the same rows", () =>
    Effect.gen(function* () {
      const ids = yield* judgedSet(Kind.make("rebuild/k1"));
      const db = yield* Db;
      const snapshot = yield* db.select().from(judgedPoolTable).orderBy(asc(judgedPoolTable.jobId));
      const own = snapshot.filter((row) => (ids as ReadonlyArray<string>).includes(row.jobId));
      expect(own).toHaveLength(4);
      expect(own.some((row) => row.outcome === null)).toBe(true);

      // Corrupt the rows and add a stray one: a rebuild that does nothing fails here.
      const sql = yield* SqlClient;
      yield* sql.unsafe("UPDATE projection.judged_pool SET verdict = 'corrupt', outcome = NULL, judged_day = 99");
      yield* sql.unsafe(
        "INSERT INTO projection.judged_pool (job_id, kind, verdict, outcome, judged_day) VALUES ($1, 'x', 'yes', 'agree', 1)",
        [uuid7()],
      );

      yield* Record.use((r) => r.rebuild).pipe(Effect.provide(recordOn(11)));
      expect(yield* db.select().from(judgedPoolTable).orderBy(asc(judgedPoolTable.jobId))).toEqual(snapshot);
    }).pipe(Effect.provide(envFor([]))),
  );
});
