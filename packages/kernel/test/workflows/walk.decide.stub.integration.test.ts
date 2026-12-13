/**
 * The walk, steps 5 to 8 and the shadow run, built from the stub pack (story 17, AD-23 rule 6), on `WorkflowTestLive`
 * against a fresh database, with the scripted provider from test-utils: one test per row of the plan's I/O matrix and
 * one per edge of the walk flowchart from `kind` on. The receipt pack's walk is tested in
 * `walk.decide.receipts.integration.test.ts`.
 *
 * Fixtures: the stub's reading is `books` of size 3 (or the size a test asks for), its kind `special/r1`; the policy
 * holds rule r1 (books) and, where a test asks for it, r2 (films); the stub's one trigger is `over-limit` (size over
 * 10). A ruling is found by the job id in the decision input (the row's receipt number is the job id).
 */
import { assert, expect, layer } from "@effect/vitest";
import type { Trigger } from "@kernel/domain/events/walk";
import { type ImageId, JobId, MemoryVersionId, PrecedentId, RunId } from "@kernel/domain/ids";
import { Kind, type ModelReference } from "@kernel/domain/vocabulary";
import { StepFailed, WorkflowFailed } from "@kernel/durable/errors";
import { ProviderUnavailable } from "@kernel/kernel/gateway/errors";
import { Gateway, type GatewayShape } from "@kernel/kernel/gateway/Gateway";
import type { PriceList } from "@kernel/kernel/gateway/priceList";
import type { ProviderLayer } from "@kernel/kernel/gateway/providers";
import type { PolicyVersion } from "@kernel/kernel/settings/Settings";
import type { SettingValues } from "@kernel/kernel/settings/SettingValues";
import { appendKeyed } from "@kernel/kernel/workflows/steps/context";
import { reasonCheck } from "@kernel/kernel/workflows/steps/reasonCheck";
import { walkOf } from "@kernel/kernel/workflows/walk";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { type RightAnswerRow, type RightAnswers, layer as scriptedLayer } from "@kernel/test-utils/scriptedProvider";
import { stubBundleVersion, stubModels, stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { Cause, Effect, Exit, Layer, Metric } from "effect";
import type { Prompt } from "effect/ai";
import { capturingProvider, providerFailure, readingAnswer } from "../gateway/doubles.js";
import {
  budgetFor,
  engineFor,
  eventOf,
  eventsByStep,
  pngBytes,
  pricesFor,
  receive,
  runWalk,
  servicesFor,
  sha256,
  storedOfJob,
  tagsOfJob,
  uuid7,
  type VersionedPrecedent,
  type Walk,
  walkEnd,
} from "./support.js";

type Stub = typeof stubPack;

const walk = walkOf(stubPack);

const STUDENT = stubBundleVersion.bundle.model.modelId;
const TEACHER = stubModels.teacher.modelId;
/** A model whose every ruling is the stored wrong one. */
const wrongRuling = (modelId: string) => `${modelId}+*/*/StubRuling@100`;

/** The kind of a `books` reading: category `special`, rule r1. */
const KIND = Kind.make("special/r1");

const RIGHT_RULING = { outcome: "yes", ruleId: "r1", reason: "Rule r1 covers books.", confidence: 0.9 } as const;

/** The stub policy with a second rule, r2 on films: a ruling citing r2 names a rule that exists, on another topic. */
const twoRules: PolicyVersion<Stub> = {
  ...stubPolicyVersion,
  policy: {
    rules: [
      { id: "r1", topic: "books" },
      { id: "r2", topic: "films" },
    ],
  },
};

interface Setup {
  readonly student?: string;
  readonly teacher?: string;
  readonly size?: number;
  readonly wrong?: unknown;
  readonly right?: unknown;
  readonly cases?: RightAnswerRow["cases"];
  readonly earned?: ReadonlyArray<Kind>;
  readonly precedents?: ReadonlyArray<VersionedPrecedent>;
  readonly policy?: PolicyVersion<Stub>;
  readonly values?: SettingValues;
  readonly prices?: PriceList;
  readonly slot?: ProviderLayer<RightAnswers>;
  readonly walk?: Walk;
  readonly pack?: Stub;
  /** Replaces the gateway with one built from the real one. */
  readonly gateway?: (real: GatewayShape) => GatewayShape;
}

/** The scripted row of one job: its reading, scores and category as in story 16, and the ruling. */
const rowFor = (imageId: ImageId, jobId: JobId, setup: Setup): RightAnswerRow => ({
  receiptNumber: jobId,
  imageId,
  kind: KIND,
  subKind: "a",
  answers: {
    StubReading: { right: { topic: "books", size: setup.size ?? 3 } },
    legible: { right: 0.95 },
    topic: { right: 0.95 },
    size: { right: 0.95 },
    category: { right: "special" },
    StubRuling: {
      right: (setup.right ?? RIGHT_RULING) as never,
      ...(setup.wrong === undefined ? {} : { wrong: setup.wrong as never }),
    },
  },
  ...(setup.cases === undefined ? {} : { cases: setup.cases }),
});

const envFor = (imageId: ImageId, jobId: JobId, setup: Setup = {}) => {
  const services = servicesFor({
    pack: setup.pack ?? stubPack,
    bundle: {
      ...stubBundleVersion,
      bundle: { ...stubBundleVersion.bundle, model: { provider: "scripted", modelId: setup.student ?? STUDENT } },
    },
    policy: setup.policy ?? stubPolicyVersion,
    models: {
      ...stubModels,
      teacher: { provider: "scripted", modelId: setup.teacher ?? TEACHER } satisfies ModelReference,
    },
    slot: setup.slot ?? scriptedLayer,
    rows: [rowFor(imageId, jobId, setup)],
    earned: setup.earned ?? [],
    precedents: setup.precedents ?? [],
    ...(setup.values === undefined ? {} : { values: setup.values }),
    ...(setup.prices === undefined ? {} : { prices: setup.prices }),
  });
  const wrap = setup.gateway;
  const withGateway =
    wrap === undefined
      ? services
      : Layer.effect(
          Gateway,
          Effect.gen(function* () {
            return Gateway.of(wrap(yield* Gateway));
          }),
        ).pipe(Layer.provideMerge(services));
  return engineFor(setup.walk ?? walk, withGateway);
};

const stubItem = (imageId: ImageId) => ({ title: "A book", imageId });

/** Receives a job with its own image and runs `body` with it, on the services and engine `setup` scripts. */
const withJob = <A, E, R>(
  label: string,
  setup: Setup,
  body: (job: { readonly jobId: JobId; readonly imageId: ImageId }) => Effect.Effect<A, E, R>,
) => {
  const bytes = pngBytes(`${label}:${uuid7()}`);
  const imageId = sha256(bytes);
  const jobId = JobId.make(uuid7());
  return Effect.gen(function* () {
    yield* receive({
      jobId,
      bytes,
      item: stubItem,
      policyVersionId: (setup.policy ?? stubPolicyVersion).policyVersionId,
    });
    return yield* body({ jobId, imageId });
  }).pipe(Effect.provide(envFor(imageId, jobId, setup)));
};

/** Runs the job's walk; returns its end and its record. */
const walked = (label: string, setup: Setup) =>
  withJob(label, setup, ({ jobId }) =>
    Effect.gen(function* () {
      const { end } = yield* walkEnd(setup.walk ?? walk, jobId);
      return { end, jobId, stored: yield* storedOfJob(jobId) };
    }),
  );

const counter = (id: string) =>
  Effect.map(Metric.snapshot, (snapshots) =>
    snapshots
      .filter((s) => s.id === id)
      .reduce((total, s) => total + (s.type === "Counter" ? Number(s.state.count) : 0), 0),
  );

const call = ["ModelCallStarted", "ModelCallMetered"];
const run = ["RunStarted", ...call, "RunEnded"];
/** Steps 1 to 4 of a job whose student reading passes. */
const readByStudent = {
  entry: ["DuplicateChecked"],
  intake: [...call, "IntakeChecked"],
  "extract/student": run,
  "field-check/student": [...call, "FieldChecked"],
  kind: [...call, "KindDerived"],
};

/** A student-model double: it reads right, and fails every ruling call with a non-transient provider error. */
const studentFailsRulings = capturingProvider({
  generateText: (options, limits) =>
    options.responseFormat.type === "json" && options.responseFormat.objectName === "StubRuling"
      ? Effect.fail(providerFailure("ruling down"))
      : readingAnswer(options, limits),
});

/** Each way a decision run fails, with the setup that fails the student only and the setup that fails the teacher. */
const causes: ReadonlyArray<{
  readonly name: string;
  readonly trigger: Trigger;
  /** The step a student failure names in `PassedUp`. */
  readonly failedStep: string;
  readonly proposes: boolean;
  readonly studentOnly: Setup;
  readonly teacher: Setup;
}> = [
  {
    name: "a wrong rule",
    trigger: { _tag: "CheckFailed", check: "rule-exists" },
    failedStep: "reason-check/student",
    proposes: true,
    studentOnly: { student: wrongRuling(STUDENT), wrong: { ...RIGHT_RULING, ruleId: "r9" } },
    teacher: { teacher: wrongRuling(TEACHER), wrong: { ...RIGHT_RULING, ruleId: "r9" } },
  },
  {
    name: "a wrong topic",
    trigger: { _tag: "CheckFailed", check: "topic-matches" },
    failedStep: "reason-check/student",
    proposes: true,
    studentOnly: { student: wrongRuling(STUDENT), wrong: { ...RIGHT_RULING, ruleId: "r2" }, policy: twoRules },
    teacher: { teacher: wrongRuling(TEACHER), wrong: { ...RIGHT_RULING, ruleId: "r2" }, policy: twoRules },
  },
  {
    name: "a budget stop",
    trigger: { _tag: "StoppedOnBudget" },
    failedStep: "decide/student",
    proposes: false,
    // Only the named model is priced; the decider identity has a budget of one micro-USD.
    studentOnly: { values: budgetFor("chooser", 1), prices: pricesFor(STUDENT) },
    teacher: { values: budgetFor("chooser", 1), prices: pricesFor(TEACHER) },
  },
  {
    name: "malformed output",
    trigger: { _tag: "MalformedOutput" },
    failedStep: "decide/student",
    proposes: false,
    // The wrong ruling has an empty reason, which the proposal's Schema refuses.
    studentOnly: { student: wrongRuling(STUDENT), wrong: { ...RIGHT_RULING, reason: "" } },
    teacher: { cases: { StubRuling: { _tag: "MalformedOutput" } } },
  },
  {
    name: "a failed call",
    trigger: { _tag: "CallFailed" },
    failedStep: "decide/student",
    proposes: false,
    studentOnly: {
      slot: (modelId, limits) =>
        modelId === STUDENT ? studentFailsRulings.slot(modelId, limits) : scriptedLayer(modelId),
    },
    // Three transient failures: the first attempt and both retries (transientRetries 2).
    teacher: { cases: { StubRuling: { _tag: "TransientError", failures: 3 } } },
  },
];

layer(freshDatabaseLayer("walk_decide_stub"), { timeout: 120_000 })(
  "The walk, steps 5 to 8 and the shadow run, on the stub pack",
  (it) => {
    it.effect("REQ-107: an earned kind over the amount limit goes to the teacher, the trigger named", () =>
      Effect.gen(function* () {
        const { end, jobId, stored } = yield* walked("req-107", { size: 30, earned: [KIND] });
        expect(end).toBe("decided");
        const chosen = stored.find((s) => s.type === "LevelChosen");
        expect(chosen?.stepName).toBe("level");
        expect(chosen?.event).toEqual({
          _tag: "LevelChosen",
          jobId,
          level: "teacher",
          earned: true,
          triggers: ["over-limit"],
          shadow: false,
          bundleVersionId: stubBundleVersion.bundleVersionId,
        });
        expect(Object.keys(eventsByStep(stored))).toEqual([
          ...Object.keys(readByStudent),
          "level",
          "decide/teacher",
          "reason-check/teacher",
          "exit",
        ]);
      }),
    );

    it.effect("REQ-108: an earned kind with no trigger is decided by the student, with the pinned precedent", () => {
      const pinned: VersionedPrecedent = {
        memoryVersionId: stubBundleVersion.bundle.memoryVersionId,
        precedentId: PrecedentId.make(uuid7()),
        kind: KIND,
        precedent: { policyRef: "r1", ruling: "Second-hand books count." },
      };
      // INV-12: a precedent of another memory version, and one of another kind, are not read.
      const otherVersion: VersionedPrecedent = {
        ...pinned,
        memoryVersionId: MemoryVersionId.make(uuid7()),
        precedentId: PrecedentId.make(uuid7()),
      };
      const otherKind: VersionedPrecedent = {
        ...pinned,
        kind: Kind.make("plain/r1"),
        precedentId: PrecedentId.make(uuid7()),
      };
      return Effect.gen(function* () {
        const { end, jobId, stored } = yield* walked("req-108", {
          earned: [KIND],
          precedents: [pinned, otherVersion, otherKind],
        });
        expect(end).toBe("decided");
        expect(eventOf(stored, "LevelChosen")).toMatchObject({ level: "student", earned: true, triggers: [] });
        const started = stored.find((s) => s.type === "RunStarted" && s.stepName === "decide/student");
        expect(started?.event).toMatchObject({
          identity: "chooser",
          level: "student",
          step: "decide/student",
          purpose: "live",
          bundleVersionId: stubBundleVersion.bundleVersionId,
          input: {
            jobId,
            topic: "books",
            size: 3,
            policyVersionId: stubPolicyVersion.policyVersionId,
            precedentIds: [pinned.precedentId],
            budgetLimit: 50_000,
          },
        });
        expect(stored.some((s) => s.stepName === "decide/teacher" || s.stepName === "shadow/decide")).toBe(false);
      });
    });

    it.effect("REQ-109: a teacher decision run reads the live bundle, the teacher's model and no example turns", () => {
      const double = capturingProvider({
        generateText: (options, limits) =>
          options.responseFormat.type === "json" && options.responseFormat.objectName === "StubRuling"
            ? Effect.succeed([
                { type: "text", text: JSON.stringify(RIGHT_RULING) },
                { type: "finish", reason: "stop", usage: { inputTokens: { total: 50 }, outputTokens: { total: 9 } } },
              ])
            : readingAnswer(options, limits),
      });
      return Effect.gen(function* () {
        // The double's scoring answers pick the first category, `plain`: kind plain/r1, not earned.
        const { end, jobId, stored } = yield* walked("req-109", { slot: double.slot });
        expect(end).toBe("decided");
        const chosen = eventOf(stored, "LevelChosen");
        expect(chosen).toMatchObject({
          level: "teacher",
          earned: false,
          shadow: true,
          bundleVersionId: stubBundleVersion.bundleVersionId,
        });
        const started = stored.find((s) => s.type === "RunStarted" && s.stepName === "decide/teacher");
        expect(started?.event).toMatchObject({
          level: "teacher",
          bundleVersionId: stubBundleVersion.bundleVersionId,
          input: stubPack.decisionInput({
            jobId,
            fields: { topic: "books", size: 3 },
            policyVersionId: stubPolicyVersion.policyVersionId,
            policy: stubPolicyVersion.policy,
            precedents: [],
            budgetLimit: 50_000,
          }),
        });
        const teacherCall = stored.find((s) => s.type === "ModelCallStarted" && s.stepName === "decide/teacher");
        expect(teacherCall?.event).toMatchObject({ model: stubModels.teacher, scoring: false });
        const rulingPrompts = double.captured.language
          .filter((o) => o.responseFormat.type === "json" && o.responseFormat.objectName === "StubRuling")
          .map((o) => o.prompt.content.map((m: Prompt.Message) => m.role));
        // The teacher's run and the student's shadow run: instructions and the input, no example turns.
        expect(rulingPrompts).toEqual([
          ["system", "user"],
          ["system", "user"],
        ]);
      });
    });

    for (const cause of causes) {
      it.effect(
        `REQ-110/115: the student's decision fails by ${cause.name}; it passes up and the teacher decides`,
        () =>
          Effect.gen(function* () {
            const { end, jobId, stored } = yield* walked(`req-110-${cause.name}`, {
              ...cause.studentOnly,
              earned: [KIND],
            });
            expect(end).toBe("decided");
            const passed = stored.filter((s) => s.type === "PassedUp");
            expect(passed.map((s) => [s.stepName, s.event])).toEqual([
              ["reason-check/student", { _tag: "PassedUp", jobId, step: cause.failedStep, trigger: cause.trigger }],
            ]);
            const studentChecks = stored.filter(
              (s) => s.type === "ReasonChecked" && s.stepName === "reason-check/student",
            );
            // REQ-265: a run without a proposal is not checked.
            expect(studentChecks.length).toBe(cause.proposes ? 1 : 0);
            if (cause.proposes) expect(studentChecks[0]?.event).toMatchObject({ level: "student", passed: false });
            expect(eventOf(stored, "RunStarted", "decide/teacher")).toMatchObject({ level: "teacher" });
            expect(eventOf(stored, "DecisionIssued")).toMatchObject({ outcome: "yes", by: { level: "teacher" } });
            // An earned kind is not shadowed.
            expect(stored.some((s) => s.stepName === "shadow/decide")).toBe(false);
          }),
      );

      it.effect(`REQ-111/115/265: the teacher's decision fails by ${cause.name}; the job is handed off`, () =>
        Effect.gen(function* () {
          const { end, jobId, stored } = yield* walked(`req-111-${cause.name}`, cause.teacher);
          expect(end).toBe("handed-off");
          const handed = stored.filter((s) => s.type === "HandedOff");
          expect(handed.map((s) => [s.stepName, s.event])).toEqual([
            ["reason-check/teacher", { _tag: "HandedOff", jobId, trigger: cause.trigger }],
          ]);
          expect(stored.some((s) => s.type === "DecisionIssued")).toBe(false);
          expect(stored.some((s) => s.type === "PassedUp")).toBe(false);
          expect(stored.filter((s) => s.type === "ReasonChecked").length).toBe(cause.proposes ? 1 : 0);
          // No exit, so no shadow run either.
          expect(stored.some((s) => s.stepName === "exit" || s.stepName === "shadow/decide")).toBe(false);
        }),
      );
    }

    it.effect("REQ-110/111: a student failure, then a teacher failure, passes up and then hands off", () =>
      Effect.gen(function* () {
        const { end, stored } = yield* walked("req-110-111", {
          student: wrongRuling(STUDENT),
          teacher: wrongRuling(TEACHER),
          wrong: { ...RIGHT_RULING, ruleId: "r9" },
          earned: [KIND],
        });
        expect(end).toBe("handed-off");
        expect(
          stored.filter((s) => s.type === "PassedUp" || s.type === "HandedOff").map((s) => [s.type, s.stepName]),
        ).toEqual([
          ["PassedUp", "reason-check/student"],
          ["HandedOff", "reason-check/teacher"],
        ]);
        expect(eventOf(stored, "HandedOff")?.trigger).toEqual({ _tag: "CheckFailed", check: "rule-exists" });
      }),
    );

    it.effect("REQ-112/114: a passing decision is issued once at exit, by its run; the proposal holds the rule", () =>
      Effect.gen(function* () {
        const { end, jobId, stored } = yield* walked("req-112", { earned: [KIND] });
        expect(end).toBe("decided");
        const issued = stored.filter((s) => s.type === "DecisionIssued");
        expect(issued.length).toBe(1);
        const ended = stored.find((s) => s.type === "RunEnded" && s.stepName === "decide/student");
        const runId = (ended?.event as { readonly runId: string } | undefined)?.runId;
        expect(issued[0]?.stepName).toBe("exit");
        expect(issued[0]?.event).toEqual({
          _tag: "DecisionIssued",
          jobId,
          outcome: "yes",
          reason: RIGHT_RULING.reason,
          provisional: true,
          by: { _tag: "Run", runId, level: "student" },
        });
        // The cited rule (the stub's clause) is read through `by.runId`; REQ-114: the confidence is recorded.
        expect(ended?.event).toMatchObject({
          ending: { _tag: "Proposed", proposal: { ruleId: "r1", confidence: 0.9 } },
        });
        expect(eventOf(stored, "ReasonChecked")).toEqual({
          _tag: "ReasonChecked",
          jobId,
          runId,
          level: "student",
          checks: [
            { check: "rule-exists", passed: true },
            { check: "topic-matches", passed: true },
          ],
          passed: true,
        });
      }),
    );

    it.effect("REQ-112: an outcome outside the pack's set fails the exit step and issues nothing", () => {
      // A pack whose outcome set lacks "no", with a ruling of "no": the decision Schema refuses it.
      const narrowPack = {
        ...stubPack,
        workflow: "stub-narrow-outcomes@1",
        outcomes: ["yes"],
        ruleOutcome: "yes",
      } as unknown as Stub;
      const narrowWalk = walkOf(narrowPack);
      const setup: Setup = {
        earned: [KIND],
        walk: narrowWalk,
        pack: narrowPack,
        right: { ...RIGHT_RULING, outcome: "no" },
      };
      return withJob("req-112-invalid", setup, ({ jobId }) =>
        Effect.gen(function* () {
          const { exit } = yield* runWalk(narrowWalk, jobId);
          assert.isTrue(Exit.isFailure(exit));
          if (Exit.isFailure(exit)) {
            const error = Cause.squash(exit.cause);
            assert.isTrue(error instanceof WorkflowFailed || error instanceof StepFailed);
          }
          // The step's sealed reason is the pack result's refusal, not some other failure.
          const sealed = yield* Effect.map(Metric.snapshot, (snapshots) =>
            snapshots
              .filter(
                (m) =>
                  m.id === "kernel_sealed_failures_total" &&
                  m.attributes?.site === "step" &&
                  m.attributes?.reason === "PackResultInvalid",
              )
              .reduce((total, m) => total + (m.type === "Counter" ? Number(m.state.count) : 0), 0),
          );
          expect(sealed).toBe(1);
          const stored = yield* storedOfJob(jobId);
          expect(eventOf(stored, "ReasonChecked")).toMatchObject({ passed: true });
          expect(stored.some((s) => s.type === "DecisionIssued")).toBe(false);
        }),
      ).pipe(Effect.provideService(Metric.MetricRegistry, new Map()));
    });

    it.effect("REQ-113/114: a kind not earned is decided by the teacher; the student's rejection is a shadow run", () =>
      Effect.gen(function* () {
        const { end, stored } = yield* walked("req-113", {
          student: wrongRuling(STUDENT),
          wrong: { ...RIGHT_RULING, outcome: "no", reason: "Not covered." },
        });
        expect(end).toBe("decided");
        expect(eventOf(stored, "LevelChosen")).toMatchObject({ level: "teacher", earned: false, shadow: true });
        const issued = stored.filter((s) => s.type === "DecisionIssued");
        expect(issued.length).toBe(1);
        expect(issued[0]?.event).toMatchObject({ outcome: "yes", by: { _tag: "Run", level: "teacher" } });
        expect(eventsByStep(stored)["shadow/decide"]).toEqual(run);
        expect(eventOf(stored, "RunStarted", "shadow/decide")).toMatchObject({
          identity: "chooser",
          level: "student",
          purpose: "shadow",
          step: "shadow/decide",
        });
        expect(eventOf(stored, "RunEnded", "shadow/decide")).toMatchObject({
          level: "student",
          purpose: "shadow",
          ending: { _tag: "Proposed", proposal: { outcome: "no", confidence: 0.9 } },
        });
        expect(eventOf(stored, "ModelCallStarted", "shadow/decide")).toMatchObject({ purpose: "shadow" });
        // The shadow run follows the exit.
        const position = (step: string) => stored.find((s) => s.stepName === step)?.position ?? -1;
        expect(position("exit") < position("shadow/decide")).toBe(true);
      }),
    );

    it.effect("REQ-113: a shadow run the gateway refuses still ends the walk decided", () =>
      Effect.gen(function* () {
        const { end, stored } = yield* walked("req-113-refused", {
          gateway: (real) => ({
            ...real,
            run: ((request) =>
              request.purpose === "shadow"
                ? Effect.fail(new ProviderUnavailable())
                : real.run(request)) as GatewayShape["run"],
          }),
        });
        expect(end).toBe("decided");
        expect(eventOf(stored, "LevelChosen")).toMatchObject({ shadow: true });
        expect(eventOf(stored, "DecisionIssued")).toMatchObject({ outcome: "yes" });
        expect(stored.some((s) => s.stepName === "shadow/decide")).toBe(false);
      }),
    );

    it.effect("REQ-117: a rerun after the ladder changed keeps the recorded level and appends nothing", () => {
      const bytes = pngBytes(`req-117:${uuid7()}`);
      const imageId = sha256(bytes);
      const jobId = JobId.make(uuid7());
      return Effect.gen(function* () {
        const first = yield* Effect.gen(function* () {
          yield* receive({ jobId, bytes, item: stubItem, policyVersionId: stubPolicyVersion.policyVersionId });
          const result = yield* walkEnd(walk, jobId);
          return { ...result, stored: yield* storedOfJob(jobId) };
        }).pipe(Effect.provide(envFor(imageId, jobId, { earned: [KIND] })));
        // The second engine build serves a ladder on which the kind is no longer earned.
        const second = yield* Effect.gen(function* () {
          const result = yield* walkEnd(walk, jobId);
          return { ...result, stored: yield* storedOfJob(jobId) };
        }).pipe(Effect.provide(envFor(imageId, jobId, { earned: [] })));
        expect(first.end).toBe("decided");
        expect(second.end).toBe(first.end);
        expect(second.stored.map((s) => s.id)).toEqual(first.stored.map((s) => s.id));
        const chosen = second.stored.filter((s) => s.type === "LevelChosen");
        expect(chosen.map((s) => (s.event as { readonly level: string }).level)).toEqual(["student"]);
        expect(second.stored.some((s) => s.stepName === "decide/teacher" || s.stepName === "shadow/decide")).toBe(
          false,
        );
      });
    });

    it.effect("REQ-117: a rerun of the pass-up and shadow paths appends nothing and calls no model", () => {
      const paths: ReadonlyArray<Setup> = [
        { student: wrongRuling(STUDENT), wrong: { ...RIGHT_RULING, ruleId: "r9" }, earned: [KIND] },
        { student: wrongRuling(STUDENT), wrong: { ...RIGHT_RULING, outcome: "no" } },
        { teacher: wrongRuling(TEACHER), wrong: { ...RIGHT_RULING, ruleId: "r9" } },
      ];
      return Effect.forEach(paths, (setup) => {
        const bytes = pngBytes(`req-117-paths:${uuid7()}`);
        const imageId = sha256(bytes);
        const jobId = JobId.make(uuid7());
        return Effect.gen(function* () {
          const first = yield* Effect.gen(function* () {
            yield* receive({ jobId, bytes, item: stubItem, policyVersionId: stubPolicyVersion.policyVersionId });
            const result = yield* walkEnd(walk, jobId);
            return { ...result, stored: yield* storedOfJob(jobId) };
          }).pipe(Effect.provide(envFor(imageId, jobId, setup)));
          const second = yield* Effect.gen(function* () {
            const result = yield* walkEnd(walk, jobId);
            return { ...result, stored: yield* storedOfJob(jobId) };
          }).pipe(Effect.provide(envFor(imageId, jobId, setup)));
          expect(second.end).toBe(first.end);
          expect(second.stored.map((s) => s.id)).toEqual(first.stored.map((s) => s.id));
        });
      });
    });

    it.effect("rerun: a failed reason check recorded without its pass-up re-issues the pass-up once", () =>
      withJob("rerun-reason-check", {}, ({ jobId }) =>
        Effect.gen(function* () {
          const executionId = yield* walk.workflow.executionId({ jobId });
          const ctx = { jobId, executionId, purpose: "live" } as const;
          const runId = RunId.make(uuid7());
          // As a crash would leave it: the check is recorded as failed, and its pass-up was never appended.
          yield* appendKeyed(ctx, "reason-check/student", {
            _tag: "ReasonChecked",
            jobId,
            runId,
            level: "student",
            checks: [
              { check: "rule-exists", passed: false },
              { check: "topic-matches", passed: false },
            ],
            passed: false,
          });
          const decided = { runId, ending: "Proposed" } as const;
          expect(yield* reasonCheck(stubPack, ctx, "student", "student", decided)).toBe("Failed");
          expect(yield* reasonCheck(stubPack, ctx, "student", "student", decided)).toBe("Failed");
          const stored = yield* storedOfJob(jobId);
          const passed = stored.filter((s) => s.type === "PassedUp");
          expect(passed.map((s) => [s.stepName, s.event])).toEqual([
            [
              "reason-check/student",
              {
                _tag: "PassedUp",
                jobId,
                step: "reason-check/student",
                trigger: { _tag: "CheckFailed", check: "rule-exists" },
              },
            ],
          ]);
          expect(stored.some((s) => s.type === "RunStarted")).toBe(false);
          expect(yield* counter("kernel_pass_ups_total")).toBe(1);
        }),
      ).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
    );

    it.effect("REQ-266: each step of steps 5 to 8 appends the events of the walk table", () =>
      Effect.gen(function* () {
        const pass = yield* walked("req-266-pass", { earned: [KIND] });
        expect(eventsByStep(pass.stored)).toEqual({
          ...readByStudent,
          level: ["LevelChosen"],
          "decide/student": run,
          "reason-check/student": ["ReasonChecked"],
          exit: ["DecisionIssued"],
        });
        expect(Object.keys(eventsByStep(pass.stored))).toEqual([
          ...Object.keys(readByStudent),
          "level",
          "decide/student",
          "reason-check/student",
          "exit",
        ]);

        const passUp = yield* walked("req-266-pass-up", {
          student: wrongRuling(STUDENT),
          wrong: { ...RIGHT_RULING, ruleId: "r9" },
          earned: [KIND],
        });
        expect(eventsByStep(passUp.stored)).toEqual({
          ...readByStudent,
          level: ["LevelChosen"],
          "decide/student": run,
          "reason-check/student": ["ReasonChecked", "PassedUp"],
          "decide/teacher": run,
          "reason-check/teacher": ["ReasonChecked"],
          exit: ["DecisionIssued"],
        });
        expect(Object.keys(eventsByStep(passUp.stored))).toEqual([
          ...Object.keys(readByStudent),
          "level",
          "decide/student",
          "reason-check/student",
          "decide/teacher",
          "reason-check/teacher",
          "exit",
        ]);
      }),
    );

    it.effect("REQ-099: on the decision pass-up and hand-off paths the counters equal the record's events", () =>
      Effect.gen(function* () {
        const tally = { passedUp: 0, handedOff: 0 };
        const count = (jobId: JobId) =>
          Effect.map(tagsOfJob(jobId), (tags) => {
            tally.passedUp += tags.filter((t) => t === "PassedUp").length;
            tally.handedOff += tags.filter((t) => t === "HandedOff").length;
          });
        const wrong = { ...RIGHT_RULING, ruleId: "r9" };
        const paths: ReadonlyArray<Setup> = [
          { student: wrongRuling(STUDENT), wrong, earned: [KIND] },
          { student: wrongRuling(STUDENT), teacher: wrongRuling(TEACHER), wrong, earned: [KIND] },
          { teacher: wrongRuling(TEACHER), wrong },
        ];
        for (const [i, setup] of paths.entries()) {
          yield* withJob(`req-099-${i}`, setup, ({ jobId }) => Effect.andThen(walkEnd(walk, jobId), count(jobId)));
        }
        expect(tally).toEqual({ passedUp: 2, handedOff: 2 });
        expect(yield* counter("kernel_pass_ups_total")).toBe(tally.passedUp);
        expect(yield* counter("kernel_hand_offs_total")).toBe(tally.handedOff);
      }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
    );
  },
);
