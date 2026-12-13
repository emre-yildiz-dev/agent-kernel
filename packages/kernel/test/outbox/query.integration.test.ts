/**
 * `runQuery` against a fresh database (story 68): the plan's I/O matrix rows REQ-358, REQ-305, REQ-306 (every filter),
 * REQ-307 (Count), REQ-308 and REQ-309. Jobs and their events are appended through Record with the stub pack; the
 * Outbox is the real one behind a wrapper that counts its `export` calls and records the principal of each, to show
 * that a refusal fetches nothing and that every fetch is under the asker's own principal.
 *
 * The file shares one database, so each test seeds its own askers and reads only what they may see, or (for an
 * operator) checks only the jobs it seeded.
 */
import { expect, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { events } from "@kernel/db/schema/record";
import type { Principal } from "@kernel/domain/api/session";
import { BundleVersionId, CallId, JobId, QuestionId, RunId, type UserId } from "@kernel/domain/ids";
import { answerRowOf } from "@kernel/domain/messages/out/exports/answer";
import { TrustLabel } from "@kernel/domain/numbers";
import type { PlannedQuery } from "@kernel/domain/query";
import { Kind, type Level, WorkingDay } from "@kernel/domain/vocabulary";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { type AnswerRow, runQuery } from "@kernel/kernel/outbox/catalogue";
import { Outbox, type OutboxShape } from "@kernel/kernel/outbox/Outbox";
import { packLayer } from "@kernel/kernel/pack";
import { Record } from "@kernel/kernel/record/Record";
import { Settings } from "@kernel/kernel/settings/Settings";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { stubBundleVersion, stubModels, stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { and, count, eq, sql } from "drizzle-orm";
import { Cause, Effect, Layer, Schema } from "effect";
import { principalOf } from "../inbox/support.js";
import { decidedJob, judge } from "../workflows/dayCloseSupport.js";
import { pngBytes, uuid7 } from "../workflows/support.js";

const K1 = Kind.make("special/r1");
const K2 = Kind.make("plain/r2");
const V1 = stubBundleVersion.bundleVersionId;
const V2 = BundleVersionId.make("01937a00-0000-7000-8000-0000000068b2");

/** Record, fixed Settings (the default `questionRowCap` of 50) and the Outbox, with the Calendar on `day`. */
const envOn = (day: number) => {
  const base = Layer.mergeAll(Calendar.fixed(WorkingDay.make(day)), packLayer(stubPack));
  const services = Layer.mergeAll(
    Record.layer,
    Settings.fixed({ bundle: stubBundleVersion, policy: stubPolicyVersion, models: stubModels }),
  ).pipe(Layer.provideMerge(base));
  return Outbox.layer.pipe(Layer.provideMerge(services));
};

/** Runs `effect` over the services with the Calendar on `day`. */
const onDay = <A, E>(day: number, effect: Effect.Effect<A, E, Outbox | Record | Settings | Db>) =>
  effect.pipe(Effect.provide(envOn(day)));

interface Seeded {
  readonly kind?: Kind;
  readonly level?: Level;
  readonly bundleVersionId?: BundleVersionId;
  /** A shadow `LevelChosen` appended before the real one, with the other level and bundle version. */
  readonly shadowFirst?: boolean;
  /** The job passes up after its `LevelChosen` and a teacher-level run issues the decision. */
  readonly passedUp?: boolean;
}

/** Appends one job of `submitter` (its image, `JobReceived`, then the walk events `seeded` names). */
const seedJob = (submitter: UserId, seeded: Seeded = {}) =>
  Effect.gen(function* () {
    const record = yield* Record;
    const jobId = JobId.make(uuid7());
    const imageId = yield* record.storeImage(pngBytes(`story68:${jobId}`), "image/png");
    yield* record.append({
      event: {
        _tag: "JobReceived",
        jobId,
        item: { title: "A book", imageId },
        submitter,
        policyVersionId: stubPolicyVersion.policyVersionId,
      } as never,
    });
    if (seeded.kind !== undefined) {
      // A first `KindDerived` without a kind does not hide the later one that names it.
      yield* record.append({ event: { _tag: "KindDerived", jobId, basis: { band: "none" } } as never });
      yield* record.append({ event: { _tag: "KindDerived", jobId, kind: seeded.kind, basis: { band: "b" } } as never });
    }
    if (seeded.level !== undefined) {
      const bundleVersionId = seeded.bundleVersionId ?? V1;
      if (seeded.shadowFirst === true) {
        yield* record.append({
          event: {
            _tag: "LevelChosen",
            jobId,
            level: seeded.level === "student" ? "teacher" : "student",
            earned: false,
            triggers: [],
            shadow: true,
            bundleVersionId: bundleVersionId === V1 ? V2 : V1,
          } as never,
        });
      }
      yield* record.append({
        event: {
          _tag: "LevelChosen",
          jobId,
          level: seeded.level,
          earned: seeded.level === "student",
          triggers: [],
          shadow: false,
          bundleVersionId,
        } as never,
      });
      if (seeded.passedUp === true) {
        yield* record.append({
          event: { _tag: "PassedUp", jobId, step: "decide/student", trigger: { _tag: "StoppedOnBudget" } } as never,
        });
      }
      yield* record.append({
        event: {
          _tag: "DecisionIssued",
          jobId,
          outcome: "yes",
          reason: "Rule r1 covers books.",
          provisional: true,
          by:
            seeded.passedUp === true
              ? { _tag: "Run", runId: RunId.make(uuid7()), level: "teacher" }
              : { _tag: "Rule", rule: "r1" },
        } as never,
      });
    }
    return jobId;
  });

/** The Outbox's `export` calls made while `effect` runs, each with the principal it was made under. */
const counted = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const outbox = yield* Outbox;
    const calls: Array<{ readonly name: string; readonly principal: Principal }> = [];
    const wrapped = Outbox.of({
      ...outbox,
      export: ((name, principal, params) => {
        calls.push({ name, principal });
        return outbox.export(name, principal, params);
      }) as OutboxShape["export"],
    });
    const exit = yield* Effect.exit(Effect.provideService(effect, Outbox, wrapped));
    return { exit, calls };
  });

/** Runs the planned query as `asker` through the counting Outbox: its result, and the Outbox calls it made. */
const ask = (planned: PlannedQuery, asker: Principal) =>
  Effect.gen(function* () {
    const { exit, calls } = yield* counted(runQuery(planned, asker));
    for (const call of calls) expect(call.principal).toEqual(asker);
    return { exit, calls };
  });

/** The answer of a query that must succeed, with its rows checked against the answer row's Schema. */
const answered = (planned: PlannedQuery, asker: Principal) =>
  Effect.gen(function* () {
    const { exit, calls } = yield* ask(planned, asker);
    if (exit._tag === "Failure") return expect.fail(`the query failed: ${String(exit.cause)}`);
    expect(() => Schema.encodeUnknownSync(Schema.Array(answerRowOf(stubPack)))(exit.value.rows)).not.toThrow();
    return { ...exit.value, calls };
  });

/** The tag a refused query failed with, and how many Outbox calls it made. */
const refused = (planned: PlannedQuery, asker: Principal) =>
  Effect.gen(function* () {
    const { exit, calls } = yield* ask(planned, asker);
    if (exit._tag === "Success") return expect.fail("the query was answered");
    const failure = exit.cause.reasons.find(Cause.isFailReason);
    return { tag: failure === undefined ? "none" : (failure.error as { readonly _tag: string })._tag, calls };
  });

const jobsQuery = (filters: Extract<PlannedQuery, { _tag: "jobs" }>["filters"] = {}, rowCap = 500): PlannedQuery => ({
  _tag: "jobs",
  filters,
  aggregate: { _tag: "Count" },
  rowCap,
});

const ids = (rows: ReadonlyArray<AnswerRow>) => rows.map((row) => row.rowId);

/**
 * An operator's cost query (story 45) is answered: one fetch, of the cost export; every row tagged `cost`, none with
 * purpose `question` (REQ-309); one figure, named by the Sum's field and carrying its trust label (INV-9).
 */
const expectCostAnswered = (planned: Extract<PlannedQuery, { _tag: "cost" }>, operator: Principal) =>
  Effect.gen(function* () {
    const result = yield* answered(planned, operator);
    expect(result.calls.map((call) => call.name)).toEqual(["cost"]);
    for (const row of result.rows) {
      expect(row._tag).toBe("cost");
      expect((row.row as { readonly purpose: string }).purpose).not.toBe("question");
    }
    const field = planned.aggregate?._tag === "Sum" ? planned.aggregate.field : "cost rows";
    expect(result.figures).toHaveLength(1);
    expect(result.figures[0]?.name).toBe(field);
    expect(TrustLabel.literals).toContain(result.figures[0]?.value.label);
  });

/**
 * An operator's evals query (story 55, REQ-327): answered from the evals export alone, under the asker. Every row is an
 * evals row whose counts carry a trust label and whose upper bound is labelled estimated (INV-9, AD-24); the Count is
 * labelled counted.
 */
const expectEvalsAnswered = (operator: Principal) =>
  Effect.gen(function* () {
    const result = yield* answered({ _tag: "evals", filters: {}, aggregate: { _tag: "Count" }, rowCap: 50 }, operator);
    expect(result.calls.map((call) => call.name)).toEqual(["evals"]);
    expect(result.rows.length).toBeGreaterThan(0);
    for (const answerRow of result.rows) {
      expect(answerRow._tag).toBe("evals");
      const row = answerRow.row as {
        readonly judged: { readonly label: string };
        readonly countedErrors: { readonly label: string };
        readonly replayed: { readonly label: string };
        readonly upperBound: { readonly label: string };
      };
      for (const count of [row.judged, row.countedErrors, row.replayed]) {
        expect(TrustLabel.literals).toContain(count.label);
      }
      expect(row.upperBound.label).toBe("estimated");
    }
    expect(result.figures).toEqual([{ name: "evals rows", value: { value: result.rows.length, label: "counted" } }]);
  });

layer(freshDatabaseLayer("query_story68"), { timeout: 180_000 })("runQuery (story 68)", (it) => {
  it.effect("REQ-358: an employee who plans trace is refused, and the Outbox is never called", () =>
    onDay(
      3,
      Effect.gen(function* () {
        const employee = principalOf("employee");
        yield* seedJob(employee.userId, { kind: K1, level: "student" });
        for (const filters of [{}, { jobId: JobId.make(uuid7()) }]) {
          const { tag, calls } = yield* refused(
            { _tag: "trace", filters, aggregate: { _tag: "Count" }, rowCap: 5 },
            employee,
          );
          expect(tag).toBe("QuestionOutsideCatalogue");
          expect(calls).toEqual([]);
        }
      }),
    ),
  );

  it.effect(
    "REQ-548 (story 69): a planned NoQuery is refused QuestionNoQueryFits for every role, nothing fetched",
    () =>
      onDay(
        3,
        Effect.gen(function* () {
          const employee = principalOf("employee");
          yield* seedJob(employee.userId, { kind: K1, level: "student" });
          for (const asker of [employee, principalOf("operator"), principalOf("finance")]) {
            const { tag, calls } = yield* refused({ _tag: "NoQuery" }, asker);
            expect(tag, asker.role).toBe("QuestionNoQueryFits");
            expect(calls, asker.role).toEqual([]);
          }
        }),
      ),
  );

  it.effect(
    "REQ-305: employee plans energy or cost, finance jobs or trace, finance or employee evals: refused, nothing fetched; an operator's cost and evals are answered",
    () =>
      onDay(
        3,
        Effect.gen(function* () {
          const operator = principalOf("operator");
          const finance = principalOf("finance");
          const outside: ReadonlyArray<readonly [PlannedQuery, Principal]> = [
            [
              { _tag: "energy", filters: {}, aggregate: { _tag: "Sum", field: "microUsd" }, rowCap: 50 },
              principalOf("employee"),
            ],
            [{ _tag: "energy", filters: { purpose: "live" }, rowCap: 50 }, principalOf("employee")],
            [{ _tag: "financeQueue", filters: {}, rowCap: 50 }, finance],
            [jobsQuery(), finance],
            [{ _tag: "trace", filters: {}, rowCap: 50 }, finance],
            [{ _tag: "memory", filters: {}, rowCap: 50 }, finance],
            [{ _tag: "cost", filters: {}, rowCap: 50 }, principalOf("employee")],
            [{ _tag: "evals", filters: {}, rowCap: 50 }, finance],
            [{ _tag: "evals", filters: {}, rowCap: 50 }, principalOf("employee")],
          ];
          for (const [planned, asker] of outside) {
            const { tag, calls } = yield* refused(planned, asker);
            expect(tag, `${asker.role} ${planned._tag}`).toBe("QuestionOutsideCatalogue");
            expect(calls, `${asker.role} ${planned._tag}`).toEqual([]);
          }
          // Story 45: an operator's cost query is in the catalogue, answered from the cost export alone.
          yield* expectCostAnswered(
            { _tag: "cost", filters: {}, aggregate: { _tag: "Sum", field: "inputTokens" }, rowCap: 50 },
            operator,
          );
          // Story 55: an operator's evals query is answered; one judged acceptance gives the export a row to label.
          const { jobId } = yield* decidedJob({ outcome: "no", level: "student", kind: K1 });
          yield* Effect.flatMap(Record, (record) =>
            record.append({
              event: {
                _tag: "LevelChosen",
                jobId,
                level: "student",
                earned: false,
                triggers: [],
                shadow: false,
                bundleVersionId: V1,
              } as never,
            }),
          );
          yield* judge(jobId, "yes");
          yield* expectEvalsAnswered(operator);
        }),
      ),
  );

  it.effect("REQ-306, REQ-307: employee A's jobs queries, under every filter, hold none of B's jobs", () =>
    Effect.gen(function* () {
      const a = principalOf("employee");
      const b = principalOf("employee");
      // A and B each get the same four jobs, so every filter would match B's too without the scope.
      const seedFor = (who: UserId) =>
        Effect.gen(function* () {
          const early = yield* onDay(3, seedJob(who, { kind: K1, level: "student", bundleVersionId: V1 }));
          const undecided = yield* onDay(3, seedJob(who));
          const late = yield* onDay(5, seedJob(who, { kind: K2, level: "teacher", bundleVersionId: V2 }));
          const shadowed = yield* onDay(
            5,
            seedJob(who, { kind: K1, level: "teacher", bundleVersionId: V2, shadowFirst: true }),
          );
          return { early, undecided, late, shadowed };
        });
      const ofA = yield* seedFor(a.userId);
      const ofB = yield* seedFor(b.userId);
      const bIds = new Set<string>(Object.values(ofB));

      const cases: ReadonlyArray<readonly [string, PlannedQuery, ReadonlyArray<JobId>]> = [
        ["no filter", jobsQuery(), [ofA.early, ofA.undecided, ofA.late, ofA.shadowed]],
        ["fromDay", jobsQuery({ fromDay: WorkingDay.make(4) }), [ofA.late, ofA.shadowed]],
        ["toDay", jobsQuery({ toDay: WorkingDay.make(3) }), [ofA.early, ofA.undecided]],
        [
          "fromDay and toDay",
          jobsQuery({ fromDay: WorkingDay.make(5), toDay: WorkingDay.make(5) }),
          [ofA.late, ofA.shadowed],
        ],
        ["kind", jobsQuery({ kind: K1 }), [ofA.early, ofA.shadowed]],
        // The shadow LevelChosen (student, V1) of `shadowed` comes first and is not read.
        ["level student", jobsQuery({ level: "student" }), [ofA.early]],
        ["level teacher", jobsQuery({ level: "teacher" }), [ofA.late, ofA.shadowed]],
        ["bundle version", jobsQuery({ bundleVersionId: V1 }), [ofA.early]],
        ["kind, level and bundle", jobsQuery({ kind: K1, level: "teacher", bundleVersionId: V2 }), [ofA.shadowed]],
        ["A's own jobId", jobsQuery({ jobId: ofA.late }), [ofA.late]],
        ["B's jobId", jobsQuery({ jobId: ofB.late }), []],
        ["B's jobId with B's kind", jobsQuery({ jobId: ofB.early, kind: K1, level: "student" }), []],
        ["a jobId that does not exist", jobsQuery({ jobId: JobId.make(uuid7()) }), []],
      ];
      for (const [name, planned, expected] of cases) {
        const result = yield* onDay(5, answered(planned, a));
        expect(ids(result.rows), name).toEqual(expected);
        for (const id of ids(result.rows)) expect(bIds.has(id), name).toBe(false);
        expect(result.figures, name).toEqual([{ name: "jobs", value: { value: expected.length, label: "counted" } }]);
        expect(result.query).toEqual(planned);
        // One fetch: the asker's own jobs export.
        expect(
          result.calls.map((call) => call.name),
          name,
        ).toEqual(["jobs"]);
      }

      // A kind no job holds is refused before anything is fetched (story 69 fix, architecture 1.6.39).
      expect(yield* onDay(5, refused(jobsQuery({ kind: Kind.make("nobody/r0") }), a))).toEqual({
        tag: "QuestionPlanningFailed",
        calls: [],
      });

      // B sees B's own, never A's.
      const ofBRows = yield* onDay(5, answered(jobsQuery(), b));
      expect(ids(ofBRows.rows)).toEqual([ofB.early, ofB.undecided, ofB.late, ofB.shadowed]);
      // The operator's catalogue reads every job: each of A's and B's, asked for by its id.
      const operator = principalOf("operator");
      for (const jobId of [...Object.values(ofA), ...Object.values(ofB)]) {
        const one = yield* onDay(5, answered(jobsQuery({ jobId }), operator));
        expect(ids(one.rows)).toEqual([jobId]);
      }
    }),
  );

  it.effect(
    "story 69 fix: a planned kind no job holds is refused before anything is fetched, for every export with a kind filter",
    () =>
      Effect.gen(function* () {
        const operator = principalOf("operator");
        const held = Kind.make(`special/s69-${uuid7().slice(-8)}`);
        yield* onDay(3, seedJob(operator.userId, { kind: held, level: "student", bundleVersionId: V1 }));
        const withKind = (tag: "jobs" | "energy" | "evals" | "memory" | "drill", kind: Kind): PlannedQuery =>
          ({ _tag: tag, filters: { kind }, aggregate: { _tag: "Count" }, rowCap: 10 }) as PlannedQuery;
        for (const tag of ["jobs", "energy", "evals", "memory", "drill"] as const) {
          // A made-up kind, as a planner guessing from the export names would write it.
          expect(yield* onDay(5, refused(withKind(tag, Kind.make("receipt")), operator)), `${tag} receipt`).toEqual({
            tag: "QuestionPlanningFailed",
            calls: [],
          });
          // A kind the stub policy derives (category plain, rule r1) but no job in this file holds: refused too.
          expect(
            yield* onDay(5, refused(withKind(tag, Kind.make("plain/r1")), operator)),
            `${tag} policy kind`,
          ).toEqual({
            tag: "QuestionPlanningFailed",
            calls: [],
          });
        }
        // A kind some job holds passes the rule and is fetched.
        const passed = yield* onDay(5, answered(withKind("jobs", held), operator));
        expect(passed.calls.map((call) => call.name)).toEqual(["jobs"]);
        expect(passed.rows.length).toBe(1);
      }),
  );

  it.effect("REQ-306: a passed-up job decided by a teacher-level run matches level teacher, not student", () =>
    onDay(
      3,
      Effect.gen(function* () {
        const employee = principalOf("employee");
        const jobId = yield* seedJob(employee.userId, { kind: K1, level: "student", passedUp: true });
        expect(ids((yield* answered(jobsQuery({ level: "teacher" }), employee)).rows)).toEqual([jobId]);
        expect(ids((yield* answered(jobsQuery({ level: "student" }), employee)).rows)).toEqual([]);
        // The bundle version still comes from the LevelChosen.
        expect(ids((yield* answered(jobsQuery({ bundleVersionId: V1 }), employee)).rows)).toEqual([jobId]);
      }),
    ),
  );

  it.effect("REQ-308: 80 matching jobs, rowCap 500, setting 50: the newest 50 rows, a count of 80", () =>
    onDay(
      3,
      Effect.gen(function* () {
        const employee = principalOf("employee");
        const seeded: Array<JobId> = [];
        for (let i = 0; i < 80; i++) seeded.push(yield* seedJob(employee.userId));

        const capped = yield* answered(jobsQuery({}, 500), employee);
        expect(ids(capped.rows)).toEqual(seeded.slice(30));
        expect(capped.figures).toEqual([{ name: "jobs", value: { value: 80, label: "counted" } }]);

        // The planned cap, when it is the lower one.
        const ten = yield* answered(jobsQuery({}, 10), employee);
        expect(ids(ten.rows)).toEqual(seeded.slice(70));
        expect(ten.figures).toEqual([{ name: "jobs", value: { value: 80, label: "counted" } }]);

        // No aggregate planned: no figure.
        const plain = yield* answered({ _tag: "jobs", filters: {}, rowCap: 500 }, employee);
        expect(plain.rows).toHaveLength(50);
        expect(plain.figures).toEqual([]);
      }),
    ),
  );

  it.effect("REQ-309: no row of a jobs, trace, cost or energy query is a question's run or call", () =>
    onDay(
      3,
      Effect.gen(function* () {
        const record = yield* Record;
        const db = yield* Db;
        const employee = principalOf("employee");
        const operator = principalOf("operator");
        const jobId = yield* seedJob(employee.userId, { kind: K1, level: "student" });

        // A question's run and call, appended beside the job, with no job id: their subject is the question.
        const questionId = QuestionId.make(uuid7());
        const runId = RunId.make(uuid7());
        const callId = CallId.make(uuid7());
        const subject = { _tag: "Question", questionId } as const;
        yield* record.append({
          event: {
            _tag: "RunStarted",
            runId,
            subject,
            step: "plan",
            level: "teacher",
            purpose: "question",
            identity: "analyst",
            input: { _tag: "Planning", questionId, exports: ["jobs"], budgetLimit: 50_000 },
          } as never,
        });
        yield* record.append({
          event: {
            _tag: "ModelCallStarted",
            callId,
            subject,
            runId,
            step: "plan",
            purpose: "question",
            model: stubModels.teacher,
            scoring: false,
          } as never,
        });
        yield* record.append({
          event: { _tag: "ModelCallMetered", callId, purpose: "question", providerReported: false } as never,
        });
        const [stored] = yield* db
          .select({ n: count() })
          .from(events)
          .where(
            and(
              sql`${events.payload}->'subject'->>'questionId' = ${questionId}`,
              sql`${events.type} in ('RunStarted', 'ModelCallStarted')`,
            ),
          );
        expect(stored?.n).toBe(2);
        const [metered] = yield* db
          .select({ n: count() })
          .from(events)
          .where(and(eq(events.type, "ModelCallMetered"), sql`${events.payload}->>'callId' = ${callId}`));
        expect(metered?.n).toBe(1);

        const isQuestions = (row: AnswerRow) => {
          const fields = row.row as { readonly runId?: string; readonly callId?: string };
          return row.rowId === questionId || fields.runId === runId || fields.callId === callId;
        };

        const oneTrace = yield* answered(
          { _tag: "trace", filters: { jobId }, aggregate: { _tag: "Count" }, rowCap: 500 },
          operator,
        );
        expect(oneTrace.rows.length).toBeGreaterThan(0);
        expect(oneTrace.rows.map((row) => (row.row as { readonly event: string }).event)).toEqual([
          "JobReceived",
          "KindDerived",
          "KindDerived",
          "LevelChosen",
          "DecisionIssued",
        ]);
        expect(oneTrace.figures).toEqual([{ name: "trace entries", value: { value: 5, label: "counted" } }]);
        expect(oneTrace.rows.filter(isQuestions)).toEqual([]);

        const everyTrace = yield* answered({ _tag: "trace", filters: {}, rowCap: 500 }, operator);
        expect(everyTrace.rows.filter(isQuestions)).toEqual([]);
        expect(everyTrace.calls[0]?.name).toBe("jobs");
        for (const call of everyTrace.calls.slice(1)) expect(call.name).toBe("trace");
        // This test's job is the newest job, so its entries are among the kept rows, in append order.
        const own = new Set(ids(oneTrace.rows));
        expect(ids(everyTrace.rows).filter((id) => own.has(id))).toEqual(ids(oneTrace.rows));

        for (const asker of [operator, employee]) {
          const jobs = yield* answered(jobsQuery(), asker);
          expect(jobs.rows.filter(isQuestions)).toEqual([]);
        }
        // Story 45: the operator's cost query is answered, and none of its rows is the question's call.
        yield* expectCostAnswered(
          { _tag: "cost", filters: { purpose: "live" }, aggregate: { _tag: "Sum", field: "microUsd" }, rowCap: 50 },
          operator,
        );
        // The energy line (story 44) reads perDecision rows only: none is the question's, none has its purpose.
        const energy = yield* answered(
          { _tag: "energy", filters: {}, aggregate: { _tag: "Count" }, rowCap: 500 },
          operator,
        );
        expect(energy.rows.filter(isQuestions)).toEqual([]);
        for (const row of energy.rows) expect((row.row as { readonly purpose: string }).purpose).not.toBe("question");
      }),
    ),
  );

  it.effect("a trace of a job that does not exist is zero rows and a count of 0", () =>
    onDay(
      3,
      Effect.gen(function* () {
        const result = yield* answered(
          { _tag: "trace", filters: { jobId: JobId.make(uuid7()) }, aggregate: { _tag: "Count" }, rowCap: 50 },
          principalOf("operator"),
        );
        expect(result.rows).toEqual([]);
        expect(result.figures).toEqual([{ name: "trace entries", value: { value: 0, label: "counted" } }]);
        expect(result.calls.map((call) => call.name)).toEqual(["trace"]);
      }),
    ),
  );
});
