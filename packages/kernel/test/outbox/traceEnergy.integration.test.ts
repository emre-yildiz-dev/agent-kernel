/**
 * The `trace` and `energy` exports against a fresh database (story 30): one test per row of the plan's I/O matrix.
 * Jobs are walked with the stub pack on the in-memory engine, each walk over services whose Calendar is fixed on the
 * day the test names, all over the file's one database; verdicts and the daily-cap job are appended through Record.
 * The `Db` counts its queries with a Drizzle logger.
 *
 * Each test seeds the working days it reads itself, so it passes alone (`-t`) and in any order: the trace tests use
 * days 1 and 2, the two-day energy test days 3 and 4, the INV-9 tests days 5 to 7, the job's own energy (story 33) day
 * 8, and the bounded-read test day 20,
 * the file's highest, so that a read without params (the last recorded day) is its own day whatever ran before.
 */
import { expect, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { events } from "@kernel/db/schema/record";
import { CallId, type ImageId, JobId, UserId } from "@kernel/domain/ids";
import { Kind, type ModelReference, WorkingDay } from "@kernel/domain/vocabulary";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Gateway } from "@kernel/kernel/gateway/Gateway";
import { PriceLists } from "@kernel/kernel/gateway/priceList";
import { Outbox } from "@kernel/kernel/outbox/Outbox";
import { packLayer } from "@kernel/kernel/pack";
import { Record } from "@kernel/kernel/record/Record";
import { Settings } from "@kernel/kernel/settings/Settings";
import { walkOf } from "@kernel/kernel/workflows/walk";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { type RightAnswerRow, RightAnswers, layer as scriptedLayer } from "@kernel/test-utils/scriptedProvider";
import { stubBundleVersion, stubModels, stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { and, between, eq, inArray } from "drizzle-orm";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import { EffectLogger } from "drizzle-orm/effect-postgres";
import { Effect, Layer } from "effect";
import { principalOf } from "../inbox/support.js";
import {
  decisionReaders,
  engineFor,
  ladderEarning,
  memoryHolding,
  pngBytes,
  pricesFor,
  receive,
  sha256,
  storedOfJob,
  uuid7,
  walkEnd,
} from "../workflows/support.js";

const walk = walkOf(stubPack);

const STUDENT = stubBundleVersion.bundle.model.modelId;
const TEACHER = stubModels.teacher.modelId;
const SCORING = stubModels.scoring.modelId;
/** A model whose every ruling is the stored wrong one. */
const wrongRuling = (modelId: string) => `${modelId}+*/*/StubRuling@100`;
const KIND = Kind.make("special/r1");
const RIGHT_RULING = { outcome: "yes", ruleId: "r1", reason: "Rule r1 covers books.", confidence: 0.9 } as const;
const WRONG_RULING = { ...RIGHT_RULING, ruleId: "r9" };

/** Every model priced. */
const ALL_PRICED = pricesFor(STUDENT, wrongRuling(STUDENT), TEACHER, wrongRuling(TEACHER), SCORING);

/** The day of the bounded-read test: the file's highest. */
const BOUNDED_DAY = 20;

/** The queries the file's `Db` has issued. */
const queries = { count: 0 };

/** `Db` over the file's `PgClient`, with a Drizzle logger that counts every query. */
const countingDb = Layer.effect(
  Db,
  PgDrizzle.make().pipe(
    // The counting logger is merged last, so it replaces the default no-op one.
    Effect.provide(
      Layer.merge(PgDrizzle.DefaultServices, EffectLogger.layerFromDrizzle({ logQuery: () => void queries.count++ })),
    ),
  ),
);

interface Setup {
  readonly day: number;
  readonly student?: string;
  readonly teacher?: string;
  readonly earned?: ReadonlyArray<Kind>;
  readonly prices?: typeof ALL_PRICED;
  readonly legible?: number;
}

const rowFor = (imageId: ImageId, jobId: JobId, setup: Setup): RightAnswerRow => ({
  receiptNumber: jobId,
  imageId,
  kind: KIND,
  subKind: "a",
  answers: {
    StubReading: { right: { topic: "books", size: 3 } },
    legible: { right: setup.legible ?? 0.95 },
    topic: { right: 0.95 },
    size: { right: 0.95 },
    category: { right: "special" },
    StubRuling: { right: RIGHT_RULING as never, wrong: WRONG_RULING as never },
  },
});

/**
 * The kernel's services as `servicesFor` builds them, with the Calendar fixed on `setup.day` and the counting `Db`;
 * then the walk on a fresh engine and the Outbox over them.
 */
const envOn = (rows: ReadonlyArray<RightAnswerRow>, setup: Setup) => {
  const base = Layer.mergeAll(Calendar.fixed(WorkingDay.make(setup.day)), packLayer(stubPack), countingDb);
  const services = Layer.mergeAll(
    Record.layer,
    Settings.fixed({
      bundle: {
        ...stubBundleVersion,
        bundle: { ...stubBundleVersion.bundle, model: { provider: "scripted", modelId: setup.student ?? STUDENT } },
      },
      policy: stubPolicyVersion,
      models: {
        ...stubModels,
        teacher: { provider: "scripted", modelId: setup.teacher ?? TEACHER } satisfies ModelReference,
      },
    }),
    PriceLists.fixed(setup.prices ?? ALL_PRICED),
    RightAnswers.inMemory(rows, decisionReaders),
    ladderEarning(setup.earned ?? []),
    memoryHolding([]),
  ).pipe(Layer.provideMerge(base));
  const gateway = Gateway.layer({ mode: "simulation", scripted: scriptedLayer }).pipe(Layer.provideMerge(services));
  return Outbox.layer.pipe(Layer.provideMerge(engineFor(walk, gateway)));
};

const stubItem = (imageId: ImageId) => ({ title: "A book", imageId });

/** Receives one job on `setup.day` and walks it to its end. */
const walked = (label: string, setup: Setup) => {
  const bytes = pngBytes(`${label}:${uuid7()}`);
  const imageId = sha256(bytes);
  const jobId = JobId.make(uuid7());
  return Effect.gen(function* () {
    yield* receive({ jobId, bytes, item: stubItem, policyVersionId: stubPolicyVersion.policyVersionId });
    const { end } = yield* walkEnd(walk, jobId);
    return { jobId, end };
  }).pipe(Effect.provide(envOn([rowFor(imageId, jobId, setup)], setup)));
};

/** Appends finance's verdict on the job, on `day`. */
const verdictOn = (day: number, jobId: JobId) =>
  Effect.gen(function* () {
    const record = yield* Record;
    yield* record.append({
      event: {
        _tag: "VerdictReceived",
        jobId,
        judge: UserId.make(uuid7()),
        verdict: "yes",
        form: { note: "" },
      } as never,
    });
  }).pipe(Effect.provide(envOn([], { day })));

/** Runs `effect` with the Outbox over services fixed on `day`. */
const onDay = <A, E>(day: number, effect: Effect.Effect<A, E, Outbox | Record | Db>) =>
  effect.pipe(Effect.provide(envOn([], { day })));

/** The sum of the raw `ModelCallMetered` costs of the jobs, read from `record.events`. */
const rawCost = (jobIds: ReadonlyArray<JobId>) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const rows = yield* db
      .select({ payload: events.payload })
      .from(events)
      .where(and(eq(events.type, "ModelCallMetered"), inArray(events.jobId, [...jobIds])));
    return rows.reduce(
      (sum, row) => sum + ((row.payload as { readonly cost?: { readonly microUsd: number } }).cost?.microUsd ?? 0),
      0,
    );
  });

/** The `DecisionIssued` events of `[fromDay, toDay]`, counted from `record.events`. */
const rawDecisions = (fromDay: number, toDay: number) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const rows = yield* db
      .select({ position: events.position })
      .from(events)
      .where(and(eq(events.type, "DecisionIssued"), between(events.workingDay, fromDay, toDay)));
    return rows.length;
  });

/** Decisions under `live` plus decisions without energy: every decision of the range, each once. */
const decisionsOf = (value: EnergyValue) =>
  value.perDecision.filter((r) => r.purpose === "live").reduce((sum, r) => sum + r.decisions.value, 0) +
  (value.decisionsWithoutEnergy ?? []).reduce((sum, r) => sum + r.decisions.value, 0);

type EnergyValue = Effect.Success<ReturnType<typeof energyOf>>;
const energyOf = (params?: unknown) =>
  Effect.gen(function* () {
    const outbox = yield* Outbox;
    return yield* outbox.export("energy", principalOf("operator"), params);
  });

/** Every amount of the export's sums. */
const totalOf = (value: EnergyValue) =>
  [...value.perDecision, ...(value.withoutDecision ?? []), ...(value.unallocatedReplay ?? [])].reduce(
    (sum, row) => sum + row.energy.microUsd,
    0,
  );

const tagOf = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) => error._tag);

layer(freshDatabaseLayer("outbox_story30_trace_energy"), { timeout: 180_000 })("trace and energy (story 30)", (it) => {
  it.effect("REQ-151: a pass-up job with a verdict: one entry per event, in append order, amounts labelled", () =>
    Effect.gen(function* () {
      const { jobId, end } = yield* walked("pass-up", {
        day: 1,
        student: wrongRuling(STUDENT),
        earned: [KIND],
      });
      expect(end).toBe("decided");
      yield* verdictOn(1, jobId);
      const trace = yield* onDay(
        1,
        Effect.gen(function* () {
          const outbox = yield* Outbox;
          const stored = yield* storedOfJob(jobId);
          const value = yield* outbox.export("trace", principalOf("operator"), { jobId });
          return { stored, value };
        }),
      );
      const { stored, value } = trace;
      expect(value._tag).toBe("trace");
      expect(value.jobId).toBe(jobId);
      expect(value.entries.map((e) => e.eventId)).toEqual(stored.map((s) => s.id));
      const positions = stored.map((s) => s.position);
      expect(positions).toEqual([...positions].sort((a, b) => a - b));
      expect(value.entries.map((e) => e.event)).toEqual(stored.map((s) => s.event._tag));

      const passedUp = value.entries.find((e) => e.event === "PassedUp");
      expect(passedUp?.trigger).toEqual({ _tag: "CheckFailed", check: "rule-exists" });
      const meteredEntries = value.entries.filter((e) => e.event === "ModelCallMetered");
      expect(meteredEntries.length).toBeGreaterThan(0);
      for (const entry of meteredEntries) {
        expect(entry.callId).toBeDefined();
        expect(entry.inputTokens?.label).toBeDefined();
        expect(entry.outputTokens?.label).toBeDefined();
        expect(entry.cost?.label).toBeDefined();
        expect(entry.cost?.priceListVersionId).toBe(ALL_PRICED.priceListVersionId);
      }
      const decision = value.entries.find((e) => e.event === "DecisionIssued");
      expect(decision).toMatchObject({ outcome: "yes", reason: RIGHT_RULING.reason, level: "teacher" });
      expect(value.entries.find((e) => e.event === "VerdictReceived")?.outcome).toBe("yes");
      const runStarted = value.entries.find((e) => e.event === "RunStarted");
      expect(runStarted?.identity).toBeDefined();
      // No content: no item, input, proposal, extracted field, confidence or basis (story 33 keeps it so).
      for (const entry of value.entries) {
        for (const key of ["item", "input", "ending", "proposal", "fields", "form", "confidence", "basis"]) {
          expect(Object.keys(entry)).not.toContain(key);
        }
      }

      // Story 33: what the events already carry, passed on.
      const byTag = (tag: string) => value.entries.filter((e) => e.event === tag);
      const storedOf = (tag: string) => stored.filter((s) => s.event._tag === tag).map((s) => s.event as never);
      for (const [entry, event] of byTag("ModelCallStarted").map(
        (e, i) => [e, storedOf("ModelCallStarted")[i]] as const,
      )) {
        expect(entry.model).toEqual((event as { readonly model: unknown }).model);
      }
      for (const entry of byTag("RunStarted")) {
        expect(entry.budgetLimit?.label).toBe("counted");
        expect(Number.isSafeInteger(entry.budgetLimit?.value)).toBe(true);
        // The budget limit is the one field read from the recorded input.
        expect(Object.keys(entry)).not.toContain("input");
      }
      const [level] = byTag("LevelChosen");
      const [levelEvent] = storedOf("LevelChosen") as ReadonlyArray<{
        readonly triggers: ReadonlyArray<string>;
        readonly earned: boolean;
        readonly shadow: boolean;
        readonly bundleVersionId: string;
      }>;
      expect(level).toMatchObject({
        triggers: levelEvent?.triggers,
        earned: true,
        shadow: levelEvent?.shadow,
        bundleVersionId: levelEvent?.bundleVersionId,
      });
      const [intake] = byTag("IntakeChecked");
      expect(intake?.threshold?.label).toBe("counted");
      expect(intake?.passed).toBe(true);
      for (const [entry, event] of byTag("FieldChecked").map((e, i) => [e, storedOf("FieldChecked")[i]] as const)) {
        const recorded = event as {
          readonly scores: ReadonlyArray<{ readonly field: string; readonly probability: number }>;
          readonly threshold: number;
          readonly passed: boolean;
        };
        expect(entry.scores).toEqual(
          recorded.scores.map(({ field, probability }) => ({ field, score: { value: probability, label: "counted" } })),
        );
        expect(entry.threshold).toEqual({ value: recorded.threshold, label: "counted" });
        expect(entry.passed).toBe(recorded.passed);
      }
      for (const [entry, event] of byTag("ReasonChecked").map((e, i) => [e, storedOf("ReasonChecked")[i]] as const)) {
        const recorded = event as { readonly checks: unknown; readonly passed: boolean };
        expect(entry.checks).toEqual(recorded.checks);
        expect(entry.passed).toBe(recorded.passed);
      }
      // The student's ruling failed the reason check, which is why the job passed up.
      expect(byTag("ReasonChecked").some((e) => e.passed === false)).toBe(true);
      const [verdict] = byTag("VerdictReceived");
      const [verdictEvent] = storedOf("VerdictReceived") as ReadonlyArray<{
        readonly judge: string;
        readonly form: unknown;
      }>;
      expect(verdict?.judge).toBe(verdictEvent?.judge);
      expect(verdict?.verdictForm).toEqual(verdictEvent?.form);

      const [received] = storedOf("JobReceived") as ReadonlyArray<{
        readonly submitter: string;
        readonly policyVersionId: string;
      }>;
      expect(value.summary).toEqual({
        submitter: received?.submitter,
        policyVersionId: received?.policyVersionId,
        kind: KIND,
        bundleVersionId: levelEvent?.bundleVersionId,
      });
    }),
  );

  it.effect("story 33: the job's energy is the energy rule's, as the energy export sums it", () =>
    Effect.gen(function* () {
      const { jobId, end } = yield* walked("energy-of-job", { day: 8 });
      expect(end).toBe("decided");
      const { trace, energy, cost } = yield* onDay(
        8,
        Effect.gen(function* () {
          const outbox = yield* Outbox;
          const trace = yield* outbox.export("trace", principalOf("operator"), { jobId });
          const energy = yield* outbox.export("energy", principalOf("operator"), { fromDay: 8, toDay: 8 });
          const cost = yield* rawCost([jobId]);
          return { trace, energy, cost };
        }),
      );
      // The only decision of day 8: the export's live and shadow rows are this job's alone.
      const sumOf = (purpose: string) =>
        energy.perDecision.filter((r) => r.purpose === purpose).reduce((sum, r) => sum + r.energy.microUsd, 0);
      expect(trace.energy?.live?.money.microUsd).toBe(sumOf("live"));
      expect(trace.energy?.shadow?.money.microUsd).toBe(sumOf("shadow"));
      expect(trace.energy?.total?.money.microUsd).toBe(cost);
      expect(trace.energy?.total?.money.priceListVersionId).toBe(ALL_PRICED.priceListVersionId);
      expect(trace.energy?.replayShare).toBeUndefined();
      expect(trace.energy?.unpricedCalls).toEqual({ value: 0, label: "counted" });
    }),
  );

  it.effect("REQ-151: a hand-off after a daily-cap failure carries the DailyCap trigger", () =>
    onDay(
      2,
      Effect.gen(function* () {
        const record = yield* Record;
        const jobId = JobId.make(uuid7());
        yield* receive({
          jobId,
          bytes: pngBytes(`daily-cap:${uuid7()}`),
          item: stubItem,
          policyVersionId: stubPolicyVersion.policyVersionId,
        });
        const callId = CallId.make(uuid7());
        yield* record.append({
          jobId,
          event: {
            _tag: "ModelCallStarted",
            callId,
            subject: { _tag: "Job", jobId },
            step: "intake",
            purpose: "live",
            model: stubModels.scoring,
            scoring: true,
          } as never,
        });
        yield* record.append({
          jobId,
          event: { _tag: "ModelCallFailed", callId, purpose: "live", failure: "daily-cap" } as never,
        });
        yield* record.append({ event: { _tag: "HandedOff", jobId, trigger: { _tag: "CallFailed" } } as never });
        const value = yield* (yield* Outbox).export("trace", principalOf("operator"), { jobId });
        expect(value.entries.map((e) => e.event)).toEqual([
          "JobReceived",
          "ModelCallStarted",
          "ModelCallFailed",
          "HandedOff",
        ]);
        expect(value.entries.at(-1)?.trigger).toEqual({ _tag: "DailyCap" });
        // Story 33: the failed call's tag and the call's model; no priced call, so no sum, and one unpriced call.
        expect(value.entries[2]?.failure).toBe("daily-cap");
        expect(value.entries[1]?.model).toEqual(stubModels.scoring);
        expect(value.energy?.total).toBeUndefined();
        expect(value.energy?.unpricedCalls).toEqual({ value: 1, label: "counted" });
        expect(value.summary?.kind).toBeUndefined();

        // A daily-cap failure appended AFTER the hand-off (a later replay call on the job) does not change its cause.
        const later = JobId.make(uuid7());
        yield* receive({
          jobId: later,
          bytes: pngBytes(`daily-cap-later:${uuid7()}`),
          item: stubItem,
          policyVersionId: stubPolicyVersion.policyVersionId,
        });
        yield* record.append({ event: { _tag: "HandedOff", jobId: later, trigger: { _tag: "CallFailed" } } as never });
        const replayCall = CallId.make(uuid7());
        yield* record.append({
          jobId: later,
          event: {
            _tag: "ModelCallStarted",
            callId: replayCall,
            subject: { _tag: "Job", jobId: later },
            step: "intake",
            purpose: "replay",
            model: stubModels.scoring,
            scoring: true,
          } as never,
        });
        yield* record.append({
          jobId: later,
          event: { _tag: "ModelCallFailed", callId: replayCall, purpose: "replay", failure: "daily-cap" } as never,
        });
        const laterTrace = yield* (yield* Outbox).export("trace", principalOf("operator"), { jobId: later });
        expect(laterTrace.entries.map((e) => e.event)).toEqual([
          "JobReceived",
          "HandedOff",
          "ModelCallStarted",
          "ModelCallFailed",
        ]);
        expect(laterTrace.entries[1]?.trigger).toEqual({ _tag: "CallFailed" });

        // An earlier daily-cap failure does not rename a hand-off the cap cannot cause (a failed check).
        const checked = JobId.make(uuid7());
        yield* receive({
          jobId: checked,
          bytes: pngBytes(`daily-cap-check:${uuid7()}`),
          item: stubItem,
          policyVersionId: stubPolicyVersion.policyVersionId,
        });
        const capped = CallId.make(uuid7());
        yield* record.append({
          jobId: checked,
          event: {
            _tag: "ModelCallStarted",
            callId: capped,
            subject: { _tag: "Job", jobId: checked },
            step: "intake",
            purpose: "live",
            model: stubModels.scoring,
            scoring: true,
          } as never,
        });
        yield* record.append({
          jobId: checked,
          event: { _tag: "ModelCallFailed", callId: capped, purpose: "live", failure: "daily-cap" } as never,
        });
        const checkFailed = { _tag: "CheckFailed", check: "rule-exists" } as const;
        yield* record.append({ event: { _tag: "HandedOff", jobId: checked, trigger: checkFailed } as never });
        const checkedTrace = yield* (yield* Outbox).export("trace", principalOf("operator"), { jobId: checked });
        expect(checkedTrace.entries.at(-1)?.event).toBe("HandedOff");
        expect(checkedTrace.entries.at(-1)?.trigger).toEqual(checkFailed);
      }),
    ),
  );

  it.effect("REQ-151: an unknown job or bad params are NotVisible; employee and finance are RoleRefused", () =>
    onDay(
      2,
      Effect.gen(function* () {
        const outbox = yield* Outbox;
        const operator = principalOf("operator");
        expect(yield* tagOf(outbox.export("trace", operator, { jobId: uuid7() }))).toBe("NotVisible");
        expect(yield* tagOf(outbox.export("trace", operator, { job: uuid7() }))).toBe("NotVisible");
        expect(yield* tagOf(outbox.export("trace", operator))).toBe("NotVisible");
        expect(yield* tagOf(outbox.export("energy", operator, { fromDay: "three" }))).toBe("NotVisible");
        for (const role of ["employee", "finance"] as const) {
          expect(yield* tagOf(outbox.export("trace", principalOf(role), { jobId: uuid7() }))).toBe("RoleRefused");
          expect(yield* tagOf(outbox.export("energy", principalOf(role)))).toBe("RoleRefused");
        }
      }),
    ),
  );

  it.effect("REQ-175: two simulated days: rows by day, kind, level and purpose; minutes; sums equal the costs", () =>
    Effect.gen(function* () {
      // Day 3: the kind is not earned, so the teacher decides and the student shadows.
      const a = yield* walked("day-3", { day: 3 });
      expect(a.end).toBe("decided");
      yield* verdictOn(3, a.jobId);
      // Day 4: the kind is earned, the student decides; verdicts on both jobs.
      const b = yield* walked("day-4", { day: 4, earned: [KIND] });
      expect(b.end).toBe("decided");
      yield* verdictOn(4, a.jobId);
      yield* verdictOn(4, b.jobId);

      yield* onDay(
        4,
        Effect.gen(function* () {
          const both = yield* energyOf({ fromDay: 3, toDay: 4 });
          expect(both.perDecision.map((r) => [r.workingDay, r.kind, r.level, r.purpose, r.decisions.value])).toEqual([
            [3, KIND, "teacher", "live", 1],
            [3, KIND, "teacher", "shadow", 1],
            [4, KIND, "student", "live", 1],
          ]);
          for (const r of both.perDecision) {
            expect(r.decisions.label).toBe("counted");
            expect(r.energy.microUsd).toBeGreaterThan(0);
            expect(r.energy.priceListVersionId).toBe(ALL_PRICED.priceListVersionId);
          }
          expect(both.humanMinutes).toEqual([
            { workingDay: 3, minutes: { value: 2, label: "estimated" } },
            { workingDay: 4, minutes: { value: 4, label: "estimated" } },
          ]);
          const raw = yield* rawCost([a.jobId, b.jobId]);
          expect(raw).toBeGreaterThan(0);
          expect(totalOf(both)).toBe(raw);
          expect(both.unpricedCalls).toEqual({ value: 0, label: "counted" });
          expect(both.decisionsWithoutEnergy).toEqual([]);
          expect(decisionsOf(both)).toBe(yield* rawDecisions(3, 4));
          expect(both.perQuestion).toEqual([]);
          expect(both.distillation).toEqual([]);

          const day4 = yield* energyOf({ fromDay: 4, toDay: 4 });
          expect(day4.perDecision.map((r) => r.workingDay)).toEqual([4]);
          expect(day4.humanMinutes).toEqual([{ workingDay: 4, minutes: { value: 4, label: "estimated" } }]);
        }),
      );
    }),
  );

  it.effect("REQ-175: bounded reads: energy with a range 3 queries, without 4 (the last recorded day); trace 2", () =>
    Effect.gen(function* () {
      const { jobId, end } = yield* walked("bounded", { day: BOUNDED_DAY });
      expect(end).toBe("decided");
      yield* onDay(
        BOUNDED_DAY,
        Effect.gen(function* () {
          const outbox = yield* Outbox;
          const operator = principalOf("operator");
          const counted = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
            Effect.gen(function* () {
              const before = queries.count;
              const value = yield* effect;
              return { value, issued: queries.count - before };
            });
          const ranged = yield* counted(
            outbox.export("energy", operator, { fromDay: BOUNDED_DAY, toDay: BOUNDED_DAY }),
          );
          // The jobs' rows, the perQuestion rows (story 71), the distillation rows (story 59).
          expect(ranged.issued).toBe(3);
          expect(ranged.value.perDecision.map((r) => r.workingDay)).toContain(BOUNDED_DAY);
          // No params: the last recorded day, this test's own (the file's highest), in four queries: the `max` first.
          const unranged = yield* counted(outbox.export("energy", operator));
          expect(unranged.issued).toBe(4);
          expect(unranged.value).toEqual(ranged.value);
          const trace = yield* counted(outbox.export("trace", operator, { jobId }));
          // The job's events, and its decision day's rows for its energy through the rule (story 33).
          expect(trace.issued).toBe(2);
          expect(trace.value.jobId).toBe(jobId);
        }),
      );
    }),
  );

  it.effect("INV-9: a call metered without a cost is counted in unpricedCalls and in no sum", () =>
    Effect.gen(function* () {
      // The scoring model is not priced: its calls are metered without a cost.
      const { jobId, end } = yield* walked("unpriced", {
        day: 5,
        prices: pricesFor(STUDENT, TEACHER),
      });
      expect(end).toBe("decided");
      yield* onDay(
        5,
        Effect.gen(function* () {
          const value = yield* energyOf({ fromDay: 5, toDay: 5 });
          const stored = yield* storedOfJob(jobId);
          const unpriced = stored.filter(
            (s) => s.event._tag === "ModelCallMetered" && (s.event as { readonly cost?: unknown }).cost === undefined,
          ).length;
          expect(unpriced).toBeGreaterThan(0);
          expect(value.unpricedCalls).toEqual({ value: unpriced, label: "counted" });
          expect(totalOf(value)).toBe(yield* rawCost([jobId]));
        }),
      );
    }),
  );

  it.effect("INV-9: a decision by rule (unreadable) has a row without level", () =>
    Effect.gen(function* () {
      const { end } = yield* walked("unreadable", { day: 6, legible: 0.1 });
      expect(end).toBe("rejected");
      yield* onDay(
        6,
        Effect.gen(function* () {
          const value = yield* energyOf({ fromDay: 6, toDay: 6 });
          expect(value.perDecision).toHaveLength(1);
          const [row] = value.perDecision;
          expect(row?.purpose).toBe("live");
          expect(row !== undefined && "level" in row).toBe(false);
          expect(row?.energy.microUsd).toBeGreaterThan(0);
          expect(decisionsOf(value)).toBe(yield* rawDecisions(6, 6));
        }),
      );
    }),
  );

  it.effect("INV-9: a handed-off job's energy is in withoutDecision, not dropped", () =>
    Effect.gen(function* () {
      const { jobId, end } = yield* walked("handed-off", {
        day: 7,
        student: wrongRuling(STUDENT),
        teacher: wrongRuling(TEACHER),
        earned: [KIND],
      });
      expect(end).toBe("handed-off");
      yield* onDay(
        7,
        Effect.gen(function* () {
          const value = yield* energyOf({ fromDay: 7, toDay: 7 });
          expect(value.perDecision).toEqual([]);
          expect(value.withoutDecision?.map((r) => [r.workingDay, r.kind, r.purpose, r.jobs.value])).toEqual([
            [7, KIND, "live", 1],
          ]);
          const raw = yield* rawCost([jobId]);
          expect(raw).toBeGreaterThan(0);
          expect(totalOf(value)).toBe(raw);
        }),
      );
    }),
  );
});
