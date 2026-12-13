/**
 * The walk, steps 1 to 4, built from the stub pack (story 16, AD-23 rule 6), on `WorkflowTestLive` against a fresh
 * database, with the scripted provider from test-utils: one test per row of story 16's I/O matrix, and the rerun
 * check. Since story 17 the walk runs on through steps 5 to 8: with no kind earned, a job that passes steps 1 to 4 is
 * decided by the teacher and shadowed by the student, and ends `decided`. Steps 5 to 8 are tested in
 * `walk.decide.stub.integration.test.ts`; the receipt pack's walk in `walk.receipts.integration.test.ts`.
 */
import { assert, expect, layer } from "@effect/vitest";
import type { PassedUp, Trigger } from "@kernel/domain/events/walk";
import { type ImageId, JobId } from "@kernel/domain/ids";
import { Kind, type ModelReference } from "@kernel/domain/vocabulary";
import { StepFailed, WorkflowFailed } from "@kernel/durable/errors";
import type { PriceList } from "@kernel/kernel/gateway/priceList";
import type { ProviderLayer } from "@kernel/kernel/gateway/providers";
import type { ModelReferences } from "@kernel/kernel/settings/Settings";
import type { SettingValues } from "@kernel/kernel/settings/SettingValues";
import { appendKeyed } from "@kernel/kernel/workflows/steps/context";
import { walkOf } from "@kernel/kernel/workflows/walk";
import { everythingTheExporterShips, recordingTracing } from "@kernel/observability/spans/spanRecorder";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { type RightAnswerRow, type RightAnswers, layer as scriptedLayer } from "@kernel/test-utils/scriptedProvider";
import { stubBundleVersion, stubModels, stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { Cause, Effect, Exit, Layer, Logger, Metric } from "effect";
import { Base64 } from "effect/encoding";
import { SqlClient } from "effect/sql/SqlClient";
import { capturingProvider, providerFailure } from "../gateway/doubles.js";
import {
  budgetFor,
  engineFor,
  eventOf,
  eventsByStep,
  isModelCall,
  pngBytes,
  pricesFor,
  receive,
  runWalk,
  servicesFor,
  storedOfJob,
  tagsOfJob,
  uuid7,
  type Walk,
  walkEnd,
} from "./support.js";

const walk = walkOf(stubPack);

// REQ-505: the walk takes the pack only; the rule outcome is the pack's `ruleOutcome`, never a second argument.
// @ts-expect-error `walkOf` takes one argument
walkOf(stubPack, { rejection: "no" });

const STUDENT = stubBundleVersion.bundle.model.modelId;
/** A student whose every reading is the stored wrong one. */
const WEAK_STUDENT = `${STUDENT}+*/*/StubReading@100`;
const WEAK_TEACHER = `${stubModels.teacher.modelId}+*/*/StubReading@100`;

/** A provider slot whose every language-model call fails with a non-transient provider error. */
const failingSlot = capturingProvider({ generateText: () => Effect.fail(providerFailure("student down")) }).slot;

const newJobId = () => JobId.make(uuid7());

/** The step names of walk steps 1 to 4, all of which the pass-up path runs. */
const stepsOneToFour = walk.steps.slice(0, 7);

/**
 * A scripted row: the right reading `books`, the wrong one `bones`; every score 0.95, but `topic` scores 0.2 when the
 * request asks about `bones`; the category `special`; the ruling yes, citing r1. The receipt number is the job id, so
 * a decision request (no image) finds the row by its input's `jobId`.
 */
const rowFor = (
  imageId: ImageId,
  jobId: JobId,
  over: { readonly answers?: RightAnswerRow["answers"]; readonly cases?: RightAnswerRow["cases"] } = {},
): RightAnswerRow => ({
  receiptNumber: jobId,
  imageId,
  kind: Kind.make("special/r1"),
  subKind: "a",
  answers: {
    StubReading: { right: { topic: "books", size: 3 }, wrong: { topic: "bones", size: 3 } },
    legible: { right: 0.95 },
    topic: { right: 0.95 },
    size: { right: 0.95 },
    category: { right: "special" },
    StubRuling: { right: { outcome: "yes", ruleId: "r1", reason: "Rule r1 covers books.", confidence: 0.9 } },
    ...over.answers,
  },
  cases: { topic: { _tag: "PrecedentDependent", marker: "bones", answer: 0.2 }, ...over.cases },
});

interface Setup {
  readonly student?: string;
  readonly teacher?: string;
  readonly values?: SettingValues;
  readonly prices?: PriceList;
  readonly answers?: RightAnswerRow["answers"];
  readonly cases?: RightAnswerRow["cases"];
  readonly walk?: Walk;
  readonly pack?: typeof stubPack;
  readonly slot?: ProviderLayer<RightAnswers>;
}

const modelsWith = (teacher: string | undefined): ModelReferences => ({
  ...stubModels,
  teacher: { provider: "scripted", modelId: teacher ?? stubModels.teacher.modelId } satisfies ModelReference,
});

/** The services and a fresh engine for one image's job, scripted by `setup`. */
const envFor = (imageId: ImageId, jobId: JobId, setup: Setup = {}) =>
  engineFor(
    setup.walk ?? walk,
    servicesFor({
      pack: setup.pack ?? stubPack,
      bundle: {
        ...stubBundleVersion,
        bundle: { ...stubBundleVersion.bundle, model: { provider: "scripted", modelId: setup.student ?? STUDENT } },
      },
      policy: stubPolicyVersion,
      models: modelsWith(setup.teacher),
      slot: setup.slot ?? scriptedLayer,
      rows: [
        rowFor(imageId, jobId, {
          ...(setup.answers ? { answers: setup.answers } : {}),
          ...(setup.cases ? { cases: setup.cases } : {}),
        }),
      ],
      ...(setup.values === undefined ? {} : { values: setup.values }),
      ...(setup.prices === undefined ? {} : { prices: setup.prices }),
    }),
  );

const stubItem = (imageId: ImageId) => ({ title: "A book", imageId });

/** Receives a job with its own image and runs `body` with it, on the services and engine `setup` scripts. */
const withJob = <A, E, R>(
  label: string,
  setup: Setup,
  body: (job: {
    readonly jobId: JobId;
    readonly imageId: ImageId;
    readonly bytes: Uint8Array;
  }) => Effect.Effect<A, E, R>,
) => {
  const bytes = pngBytes(`${label}:${uuid7()}`);
  const imageId = new Bun.CryptoHasher("sha256").update(bytes).digest("hex") as ImageId;
  const jobId = newJobId();
  return Effect.gen(function* () {
    yield* receive({ jobId, bytes, item: stubItem, policyVersionId: stubPolicyVersion.policyVersionId });
    return yield* body({ jobId, imageId, bytes });
  }).pipe(Effect.provide(envFor(imageId, jobId, setup)));
};

const passedUpOf = (stored: ReadonlyArray<{ readonly type: string; readonly event: unknown }>) =>
  stored.find((s) => s.type === "PassedUp")?.event as PassedUp | undefined;

const counter = (id: string) =>
  Effect.map(Metric.snapshot, (snapshots) =>
    snapshots
      .filter((s) => s.id === id)
      .reduce((total, s) => total + (s.type === "Counter" ? Number(s.state.count) : 0), 0),
  );

const capturingLogs = () => {
  const lines: Array<string> = [];
  return { lines, layer: Logger.layer([Logger.map(Logger.formatLogFmt, (line) => void lines.push(line))]) };
};

/** The pass-up causes, each with the setup that makes the student fail by it, and the setup that fails both levels. */
const causes: ReadonlyArray<{
  readonly name: string;
  readonly trigger: Trigger;
  readonly failedStep: string;
  readonly studentOnly?: Setup;
  readonly both: Setup;
}> = [
  {
    name: "a low field-check score",
    trigger: { _tag: "CheckFailed", check: "field-check" },
    failedStep: "field-check/student",
    studentOnly: { student: WEAK_STUDENT },
    both: { student: WEAK_STUDENT, teacher: WEAK_TEACHER },
  },
  {
    name: "a budget stop",
    trigger: { _tag: "StoppedOnBudget" },
    failedStep: "extract/student",
    studentOnly: { values: budgetFor("reader", 1), prices: pricesFor(STUDENT) },
    both: { values: budgetFor("reader", 1), prices: pricesFor(STUDENT, stubModels.teacher.modelId) },
  },
  {
    name: "malformed output",
    trigger: { _tag: "MalformedOutput" },
    failedStep: "extract/student",
    // The weak student's reading has an empty topic, which the proposal's Schema refuses.
    studentOnly: {
      student: WEAK_STUDENT,
      answers: { StubReading: { right: { topic: "books", size: 3 }, wrong: { topic: "", size: 3 } } },
    },
    both: { cases: { StubReading: { _tag: "MalformedOutput" } } },
  },
  {
    name: "a failed call",
    trigger: { _tag: "CallFailed" },
    failedStep: "extract/student",
    // The student's model fails every call; every other model id answers from the scripted table.
    studentOnly: {
      slot: (modelId, limits) => (modelId === STUDENT ? failingSlot(modelId, limits) : scriptedLayer(modelId)),
    },
    both: { cases: { StubReading: { _tag: "TransientError", failures: 3 } } },
  },
];

layer(freshDatabaseLayer("walk_stub"), { timeout: 120_000 })("The walk, steps 1 to 4, on the stub pack", (it) => {
  it.effect("REQ-382: the walk is named by the pack and lists the table's step names", () =>
    Effect.sync(() => {
      expect(walk.workflow._tag).toBe("stub-job@1");
      expect(walk.steps).toEqual([
        "entry",
        "intake",
        "extract/student",
        "field-check/student",
        "extract/teacher",
        "field-check/teacher",
        "kind",
        "level",
        "decide/student",
        "reason-check/student",
        "decide/teacher",
        "reason-check/teacher",
        "exit",
        "shadow/decide",
      ]);
    }),
  );

  it.effect("REQ-101: of two jobs with the same image, the later is rejected as a duplicate with no model call", () => {
    const bytes = pngBytes(`req-101:${uuid7()}`);
    const imageId = new Bun.CryptoHasher("sha256").update(bytes).digest("hex") as ImageId;
    const first = newJobId();
    const second = newJobId();
    return Effect.gen(function* () {
      yield* receive({ jobId: first, bytes, item: stubItem, policyVersionId: stubPolicyVersion.policyVersionId });
      yield* receive({ jobId: second, bytes, item: stubItem, policyVersionId: stubPolicyVersion.policyVersionId });
      // The later job walks first: the order of `JobReceived` decides, not the order of the walks.
      expect((yield* walkEnd(walk, second)).end).toBe("rejected");
      const stored = yield* storedOfJob(second);
      expect(stored.map((s) => s.type)).toEqual(["JobReceived", "DuplicateChecked", "DecisionIssued"]);
      expect(eventOf(stored, "DuplicateChecked")).toEqual({
        _tag: "DuplicateChecked",
        jobId: second,
        duplicateOf: first,
      });
      // REQ-505: the rule's outcome is the pack's own `ruleOutcome`, "no" for the stub pack.
      expect(stubPack.ruleOutcome).toBe("no");
      expect(eventOf(stored, "DecisionIssued")).toEqual({
        _tag: "DecisionIssued",
        jobId: second,
        outcome: stubPack.ruleOutcome,
        reason: "duplicate",
        provisional: true,
        by: { _tag: "Rule", rule: "duplicate" },
      });
      expect(stored.filter((s) => s.stepName !== null).every((s) => s.stepName === "entry")).toBe(true);

      expect((yield* walkEnd(walk, first)).end).toBe("decided");
      const firstStored = yield* storedOfJob(first);
      expect(eventOf(firstStored, "DuplicateChecked")).toEqual({ _tag: "DuplicateChecked", jobId: first });
      // The earlier job is no duplicate: it walks on and is decided by a run, not by the duplicate rule.
      expect(eventOf(firstStored, "DecisionIssued")?.by._tag).toBe("Run");
    }).pipe(Effect.provide(envFor(imageId, first)));
  });

  it.effect("REQ-102: legibility 0.79 is rejected as unreadable; 0.80 passes on", () =>
    Effect.gen(function* () {
      const low = yield* withJob("req-102-low", { answers: { legible: { right: 0.79 } } }, ({ jobId }) =>
        Effect.gen(function* () {
          expect((yield* walkEnd(walk, jobId)).end).toBe("rejected");
          return yield* storedOfJob(jobId);
        }),
      );
      expect(low.map((s) => s.type)).toEqual([
        "JobReceived",
        "DuplicateChecked",
        "ModelCallStarted",
        "ModelCallMetered",
        "IntakeChecked",
        "DecisionIssued",
      ]);
      const lowJob = eventOf(low, "IntakeChecked")?.jobId;
      expect(eventOf(low, "IntakeChecked")).toEqual({
        _tag: "IntakeChecked",
        jobId: lowJob,
        probability: 0.79,
        threshold: 0.8,
        passed: false,
      });
      expect(eventOf(low, "DecisionIssued")).toMatchObject({
        outcome: "no",
        reason: "unreadable",
        by: { _tag: "Rule", rule: "unreadable" },
      });
      expect(low.find((s) => s.type === "DecisionIssued")?.stepName).toBe("intake");

      const ok = yield* withJob("req-102-ok", { answers: { legible: { right: 0.8 } } }, ({ jobId }) =>
        Effect.gen(function* () {
          expect((yield* walkEnd(walk, jobId)).end).toBe("decided");
          return yield* storedOfJob(jobId);
        }),
      );
      expect(eventOf(ok, "IntakeChecked")).toMatchObject({ probability: 0.8, threshold: 0.8, passed: true });
      // No rule decision at intake: the job walks on and is decided by a run at `exit`.
      expect(ok.find((s) => s.type === "DecisionIssued")?.stepName).toBe("exit");
    }),
  );

  it.effect("REQ-103: the student extraction runs under the pack's identity, with the pack's input of ids", () =>
    withJob("req-103", {}, ({ jobId, imageId }) =>
      Effect.gen(function* () {
        expect((yield* walkEnd(walk, jobId)).end).toBe("decided");
        const stored = yield* storedOfJob(jobId);
        const started = stored.find((s) => s.type === "RunStarted");
        expect(started?.stepName).toBe("extract/student");
        expect(started?.event).toMatchObject({
          identity: "reader",
          level: "student",
          step: "extract/student",
          purpose: "live",
          bundleVersionId: stubBundleVersion.bundleVersionId,
          input: stubPack.extractionInput({ jobId, item: stubItem(imageId), budgetLimit: 50_000 }),
        });
      }),
    ),
  );

  for (const cause of causes) {
    if (cause.studentOnly !== undefined) {
      const studentOnly = cause.studentOnly;
      it.effect(`REQ-104/115: the student fails by ${cause.name}; it passes up and the teacher run follows`, () =>
        withJob(`req-104-${cause.name}`, studentOnly, ({ jobId }) =>
          Effect.gen(function* () {
            expect((yield* walkEnd(walk, jobId)).end).toBe("decided");
            const stored = yield* storedOfJob(jobId);
            const passed = stored.find((s) => s.type === "PassedUp");
            expect(passed?.stepName).toBe("extract/teacher");
            expect(passed?.event).toEqual({ _tag: "PassedUp", jobId, step: cause.failedStep, trigger: cause.trigger });
            const teacherRun = stored.find((s) => s.type === "RunStarted" && s.stepName === "extract/teacher");
            expect(teacherRun?.event).toMatchObject({ level: "teacher", step: "extract/teacher" });
            expect(teacherRun !== undefined && passed !== undefined && passed.position < teacherRun.position).toBe(
              true,
            );
          }),
        ),
      );
    }

    it.effect(`REQ-105/265: the teacher fails too, by ${cause.name}; the job is handed off with no kind`, () =>
      withJob(`req-105-${cause.name}`, cause.both, ({ jobId }) =>
        Effect.gen(function* () {
          expect((yield* walkEnd(walk, jobId)).end).toBe("handed-off");
          const stored = yield* storedOfJob(jobId);
          expect(passedUpOf(stored)).toEqual({
            _tag: "PassedUp",
            jobId,
            step: cause.failedStep,
            trigger: cause.trigger,
          });
          const handed = stored.find((s) => s.type === "HandedOff");
          expect(handed?.stepName).toBe("field-check/teacher");
          const teacherTrigger: Trigger = cause.trigger;
          expect(handed?.event).toEqual({ _tag: "HandedOff", jobId, trigger: teacherTrigger });
          expect(stored.some((s) => s.type === "KindDerived" || s.stepName === "kind")).toBe(false);
          expect(stored.some((s) => s.type === "DecisionIssued")).toBe(false);
          // REQ-265: a run that did not propose is not checked.
          const checks = stored.filter((s) => s.type === "FieldChecked").length;
          expect(checks).toBe(cause.trigger._tag === "CheckFailed" ? 2 : 0);
        }),
      ),
    );
  }

  it.effect("REQ-264: one failed and one passed field check are both recorded, before PassedUp and KindDerived", () =>
    withJob("req-264", { student: WEAK_STUDENT }, ({ jobId }) =>
      Effect.gen(function* () {
        expect((yield* walkEnd(walk, jobId)).end).toBe("decided");
        const stored = yield* storedOfJob(jobId);
        const checks = stored.filter((s) => s.type === "FieldChecked");
        expect(checks.map((s) => [s.stepName, (s.event as { passed: boolean }).passed])).toEqual([
          ["field-check/student", false],
          ["field-check/teacher", true],
        ]);
        expect(checks[0]?.event).toMatchObject({
          level: "student",
          threshold: 0.9,
          scores: [
            { field: "topic", probability: 0.2 },
            { field: "size", probability: 0.95 },
          ],
        });
        const position = (type: string) => stored.find((s) => s.type === type)?.position ?? -1;
        expect((checks[0]?.position ?? Infinity) < position("PassedUp")).toBe(true);
        expect((checks[1]?.position ?? Infinity) < position("KindDerived")).toBe(true);
        expect(eventOf(stored, "KindDerived")).toEqual({
          _tag: "KindDerived",
          jobId,
          kind: "special/r1",
          basis: { category: "special", rule: "r1" },
        });
      }),
    ),
  );

  it.effect("REQ-106: an invalid kind from the pack fails the step and records no KindDerived", () => {
    const badPack = { ...stubPack, workflow: "stub-bad-kind@1", deriveKind: () => ({ kind: "" as Kind, basis: {} }) };
    const badWalk = walkOf(badPack);
    return withJob("req-106", { walk: badWalk, pack: badPack }, ({ jobId }) =>
      Effect.gen(function* () {
        const { exit } = yield* runWalk(badWalk, jobId);
        assert.isTrue(Exit.isFailure(exit));
        if (Exit.isFailure(exit)) {
          const error = Cause.squash(exit.cause);
          assert.isTrue(error instanceof WorkflowFailed || error instanceof StepFailed);
        }
        const tags = yield* tagsOfJob(jobId);
        expect(tags).not.toContain("KindDerived");
        // The category call was made and metered before the pack's result was refused.
        expect(tags.slice(-2)).toEqual(["ModelCallStarted", "ModelCallMetered"]);
      }),
    );
  });

  const scoringSites = [
    { site: "intake", key: "legible" },
    { site: "field-check/student", key: "topic" },
    { site: "kind", key: "category" },
  ] as const;
  for (const { site, key } of scoringSites) {
    for (const failure of ["ScoringFailed", "ScoringOutputInvalid"] as const) {
      it.effect(`REQ-119: ${failure} at ${site} hands the job off there with ScoringFailed`, () =>
        withJob(
          `req-119-${site}-${failure}`,
          {
            cases:
              failure === "ScoringFailed"
                ? { [key]: { _tag: "TransientError", failures: 3 } }
                : { [key]: { _tag: "NoAnswer" } },
          },
          ({ jobId }) =>
            Effect.gen(function* () {
              expect((yield* walkEnd(walk, jobId)).end).toBe("handed-off");
              const stored = yield* storedOfJob(jobId);
              const handed = stored.filter((s) => s.type === "HandedOff");
              expect(handed.map((s) => [s.stepName, s.event])).toEqual([
                [site, { _tag: "HandedOff", jobId, trigger: { _tag: "ScoringFailed" } }],
              ]);
              const calls = stored.filter((s) => s.stepName === site && s.type === "ModelCallStarted").length;
              // Three attempts (transientRetries 2), or one call answered out of range.
              expect(calls).toBe(failure === "ScoringFailed" ? 3 : 1);
              expect(stored.some((s) => s.type === "PassedUp")).toBe(false);
            }),
        ),
      );
    }
  }

  it.effect("REQ-120/266: the executed steps and each step's events follow the walk table", () =>
    Effect.gen(function* () {
      const pass = yield* withJob("req-120-pass", {}, ({ jobId }) =>
        Effect.andThen(walkEnd(walk, jobId), storedOfJob(jobId)),
      );
      const call = ["ModelCallStarted", "ModelCallMetered"];
      const run = ["RunStarted", ...call, "RunEnded"];
      // No kind is earned: the teacher decides, then the student shadows (steps 5 to 8, story 17).
      const decidedByTeacher = {
        level: ["LevelChosen"],
        "decide/teacher": run,
        "reason-check/teacher": ["ReasonChecked"],
        exit: ["DecisionIssued"],
        "shadow/decide": run,
      };
      expect(eventsByStep(pass)).toEqual({
        entry: ["DuplicateChecked"],
        intake: [...call, "IntakeChecked"],
        "extract/student": run,
        "field-check/student": [...call, "FieldChecked"],
        kind: [...call, "KindDerived"],
        ...decidedByTeacher,
      });
      expect(Object.keys(eventsByStep(pass))).toEqual([
        "entry",
        "intake",
        "extract/student",
        "field-check/student",
        "kind",
        ...Object.keys(decidedByTeacher),
      ]);

      const passUp = yield* withJob("req-266-pass-up", { student: WEAK_STUDENT }, ({ jobId }) =>
        Effect.andThen(walkEnd(walk, jobId), storedOfJob(jobId)),
      );
      expect(Object.keys(eventsByStep(passUp))).toEqual([...stepsOneToFour, ...Object.keys(decidedByTeacher)]);
      expect(eventsByStep(passUp)).toEqual({
        entry: ["DuplicateChecked"],
        intake: [...call, "IntakeChecked"],
        "extract/student": run,
        "field-check/student": [...call, "FieldChecked"],
        "extract/teacher": ["PassedUp", ...run],
        "field-check/teacher": [...call, "FieldChecked"],
        kind: [...call, "KindDerived"],
        ...decidedByTeacher,
      });
    }),
  );

  it.effect("REQ-099: the pass-up and hand-off counters equal the PassedUp and HandedOff events", () =>
    Effect.gen(function* () {
      const tally = { passedUp: 0, handedOff: 0 };
      const count = (jobId: JobId) =>
        Effect.map(tagsOfJob(jobId), (tags) => {
          tally.passedUp += tags.filter((t) => t === "PassedUp").length;
          tally.handedOff += tags.filter((t) => t === "HandedOff").length;
        });
      yield* withJob("req-099-pass-up", { student: WEAK_STUDENT }, ({ jobId }) =>
        Effect.andThen(walkEnd(walk, jobId), count(jobId)),
      );
      yield* withJob("req-099-hand-off", { student: WEAK_STUDENT, teacher: WEAK_TEACHER }, ({ jobId }) =>
        Effect.andThen(walkEnd(walk, jobId), count(jobId)),
      );
      yield* withJob("req-099-intake", { cases: { legible: { _tag: "NoAnswer" } } }, ({ jobId }) =>
        Effect.andThen(walkEnd(walk, jobId), count(jobId)),
      );
      expect(tally).toEqual({ passedUp: 2, handedOff: 2 });
      expect(yield* counter("kernel_pass_ups_total")).toBe(tally.passedUp);
      expect(yield* counter("kernel_hand_offs_total")).toBe(tally.handedOff);
    }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
  );

  const rerunPaths = [
    { name: "the hand-off path", setup: { student: WEAK_STUDENT, teacher: WEAK_TEACHER }, end: "handed-off" },
    { name: "the pass-up path to a kind", setup: { student: WEAK_STUDENT }, end: "decided" },
  ] as const;
  for (const path of rerunPaths) {
    it.effect(`REQ-116: a second engine build reruns every step body on ${path.name}: no new event or call`, () => {
      const bytes = pngBytes(`req-116:${uuid7()}`);
      const imageId = new Bun.CryptoHasher("sha256").update(bytes).digest("hex") as ImageId;
      const jobId = newJobId();
      return Effect.gen(function* () {
        const first = yield* Effect.gen(function* () {
          yield* receive({ jobId, bytes, item: stubItem, policyVersionId: stubPolicyVersion.policyVersionId });
          const result = yield* walkEnd(walk, jobId);
          return { ...result, stored: yield* storedOfJob(jobId) };
        }).pipe(Effect.provide(envFor(imageId, jobId, path.setup)));
        const counted = {
          passUps: yield* counter("kernel_pass_ups_total"),
          handOffs: yield* counter("kernel_hand_offs_total"),
        };

        const second = yield* Effect.gen(function* () {
          const result = yield* walkEnd(walk, jobId);
          return { ...result, stored: yield* storedOfJob(jobId) };
        }).pipe(Effect.provide(envFor(imageId, jobId, path.setup)));

        expect(first.end).toBe(path.end);
        expect(second.end).toBe(first.end);
        expect(second.executionId).toBe(first.executionId);
        // One event per logical key: the second build stored nothing, model calls included.
        expect(second.stored.map((s) => s.id)).toEqual(first.stored.map((s) => s.id));
        expect(second.stored.filter((s) => isModelCall(s.type)).length).toBe(
          first.stored.filter((s) => isModelCall(s.type)).length,
        );
        expect(Object.keys(eventsByStep(second.stored))).toEqual(
          path.end === "decided"
            ? [...stepsOneToFour, "level", "decide/teacher", "reason-check/teacher", "exit", "shadow/decide"]
            : stepsOneToFour.filter((s) => s !== "kind"),
        );
        expect(counted).toEqual({ passUps: 1, handOffs: path.end === "handed-off" ? 1 : 0 });
        expect(yield* counter("kernel_pass_ups_total")).toBe(counted.passUps);
        expect(yield* counter("kernel_hand_offs_total")).toBe(counted.handOffs);
      }).pipe(Effect.provideService(Metric.MetricRegistry, new Map()));
    });
  }

  it.effect("rerun: a step finds its end event and appends only what is missing, without a model call", () => {
    const bytes = pngBytes(`rerun-missing:${uuid7()}`);
    const imageId = new Bun.CryptoHasher("sha256").update(bytes).digest("hex") as ImageId;
    const jobId = newJobId();
    return Effect.gen(function* () {
      yield* receive({ jobId, bytes, item: stubItem, policyVersionId: stubPolicyVersion.policyVersionId });
      const executionId = yield* walk.workflow.executionId({ jobId });
      // As a crash would leave it: intake recorded a failed check, and its decision was never appended.
      const ctx = { jobId, executionId, purpose: "live" } as const;
      yield* appendKeyed(ctx, "entry", { _tag: "DuplicateChecked", jobId });
      yield* appendKeyed(ctx, "intake", {
        _tag: "IntakeChecked",
        jobId,
        probability: 0.1,
        threshold: 0.8,
        passed: false,
      });
      expect((yield* walkEnd(walk, jobId)).end).toBe("rejected");
      const stored = yield* storedOfJob(jobId);
      expect(stored.map((s) => s.type)).toEqual(["JobReceived", "DuplicateChecked", "IntakeChecked", "DecisionIssued"]);
      expect(stored.find((s) => s.type === "DecisionIssued")?.stepName).toBe("intake");
    }).pipe(Effect.provide(envFor(imageId, jobId)));
  });

  it.effect("REQ-342: the image's marker stays in record.images only", () => {
    const MARKER = `PLANTED-walk-marker-${uuid7().slice(-12)}`;
    const bytes = pngBytes(MARKER);
    const imageId = new Bun.CryptoHasher("sha256").update(bytes).digest("hex") as ImageId;
    const jobId = newJobId();
    const tracing = recordingTracing(true);
    const logs = capturingLogs();
    return Effect.gen(function* () {
      yield* receive({ jobId, bytes, item: stubItem, policyVersionId: stubPolicyVersion.policyVersionId });
      const { polled, exit } = yield* runWalk(walk, jobId);
      assert.isTrue(Exit.isSuccess(exit));
      const sql = yield* SqlClient;
      const tables = yield* sql<{ readonly schema: string; readonly name: string }>`
        SELECT table_schema AS schema, table_name AS name FROM information_schema.tables
        WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema')`;
      assert.isTrue(tables.some((t) => t.schema === "record" && t.name === "images"));
      const dumps: Array<string> = [];
      let imagesDump = "";
      for (const table of tables) {
        const rows = yield* sql.unsafe<{ readonly dump: string | null }>(
          `SELECT string_agg(t::text, E'\\n') AS dump FROM "${table.schema}"."${table.name}" t`,
        );
        const dump = rows[0]?.dump ?? "";
        if (table.schema === "record" && table.name === "images") imagesDump = dump;
        else dumps.push(`${table.schema}.${table.name}\n${dump}`);
      }
      const hex = Buffer.from(MARKER).toString("hex");
      expect(imagesDump).toContain(hex);
      const spans = tracing.exported();
      assert.isTrue(
        spans.some((span) => span.name === "gateway.call"),
        "the gateway's span was exported",
      );
      assert.isTrue(
        spans.some((span) => span.name.includes("extract/student")),
        "the step's span was exported",
      );
      // The walk writes no log line of its own today; the line sink is kept so that one added later is checked too.
      const sinks = [
        ...dumps,
        JSON.stringify(polled),
        spans.map(everythingTheExporterShips).join("\n"),
        logs.lines.join("\n"),
      ];
      const forms = [MARKER, Base64.encode(new TextEncoder().encode(MARKER)), Base64.encode(bytes), hex];
      for (const sink of sinks) for (const form of forms) expect(sink).not.toContain(form);
    }).pipe(Effect.provide(envFor(imageId, jobId).pipe(Layer.provideMerge(Layer.mergeAll(tracing.layer, logs.layer)))));
  });
});
