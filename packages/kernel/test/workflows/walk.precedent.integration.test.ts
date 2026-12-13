/**
 * Walk step 10, `propose-precedent`, built from the stub pack (story 57, REQ-212, REQ-213, INV-12), on
 * `WorkflowTestLive` against a fresh database with the scripted provider. The teacher decides a `books` reading of kind
 * `special/r1` when the kind is not earned; a scripted `UnclearClause` case gives the ruling a precedent. The INV-12
 * test reads memory through `Memory.layer` over the same database.
 */
import { assert, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { memoryProposals, memoryVersions } from "@kernel/db/schema/memory";
import type { Principal } from "@kernel/domain/api/session";
import { type ImageId, JobId, type MemoryVersionId, RunId, UserId } from "@kernel/domain/ids";
import { Kind, WorkingDay } from "@kernel/domain/vocabulary";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Memory } from "@kernel/kernel/memory/Memory";
import { propose, reviewPrecedent } from "@kernel/kernel/memory/proposals";
import { insertMemoryVersion } from "@kernel/kernel/memory/versions";
import { packLayer } from "@kernel/kernel/pack";
import { Record } from "@kernel/kernel/record/Record";
import { proposePrecedent, proposePrecedentStep } from "@kernel/kernel/workflows/steps/proposePrecedent";
import { walkOf } from "@kernel/kernel/workflows/walk";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { type RightAnswerRow, layer as scriptedLayer } from "@kernel/test-utils/scriptedProvider";
import { stubBundleVersion, stubModels, stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { eq, max } from "drizzle-orm";
import { Effect, Layer } from "effect";
import {
  engineFor,
  eventOf,
  pngBytes,
  receive,
  servicesFor,
  sha256,
  storedOfJob,
  uuid7,
  type Walk,
  walkEnd,
} from "./support.js";

type Stub = typeof stubPack;

const KIND = Kind.make("special/r1");
const RULING = { outcome: "yes", ruleId: "r1", reason: "Rule r1 covers books.", confidence: 0.9 } as const;
const PRECEDENT = { policyRef: "r1", ruling: "Second-hand books count." } as const;

/** A teacher answer that carries `precedent`, scripted for every decision call of the job. */
const unclear = (precedent: unknown): RightAnswerRow["cases"] => ({
  StubRuling: { _tag: "UnclearClause", answer: { ...RULING, precedent } as never },
});

/** The stub pack whose kind function derives no kind: a job of it has none, and the teacher decides it. */
const noKindPack: Stub = { ...stubPack, deriveKind: ({ category }) => ({ basis: { category } }) };

const stubWalk = walkOf(stubPack);

/** Record and Calendar over the file's database, for the commits the INV-12 test makes outside a walk. */
const kernelServices = Record.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(Calendar.fixed(WorkingDay.make(3)), packLayer(stubPack))),
);
const noKindWalk = walkOf(noKindPack);

interface Setup {
  readonly cases?: RightAnswerRow["cases"];
  readonly earned?: ReadonlyArray<Kind>;
  readonly pack?: Stub;
  readonly walk?: Walk;
  /** The memory version the bundle pins; with it, memory is `Memory.layer` over the file's database. */
  readonly pinned?: MemoryVersionId;
}

const rowFor = (imageId: ImageId, jobId: JobId, setup: Setup): RightAnswerRow => ({
  receiptNumber: jobId,
  imageId,
  kind: KIND,
  subKind: "a",
  answers: {
    StubReading: { right: { topic: "books", size: 3 } },
    legible: { right: 0.95 },
    topic: { right: 0.95 },
    size: { right: 0.95 },
    category: { right: "special" },
    StubRuling: { right: RULING as never },
  },
  ...(setup.cases === undefined ? {} : { cases: setup.cases }),
});

const envFor = (imageId: ImageId, jobId: JobId, setup: Setup) =>
  engineFor(
    setup.walk ?? stubWalk,
    servicesFor({
      pack: setup.pack ?? stubPack,
      bundle:
        setup.pinned === undefined
          ? stubBundleVersion
          : { ...stubBundleVersion, bundle: { ...stubBundleVersion.bundle, memoryVersionId: setup.pinned } },
      policy: stubPolicyVersion,
      models: stubModels,
      slot: scriptedLayer,
      rows: [rowFor(imageId, jobId, setup)],
      earned: setup.earned ?? [],
      ...(setup.pinned === undefined ? {} : { memory: Memory.layer }),
    }),
  );

/** What a test's `after` may read: the walk's services. */
type Env = Layer.Success<ReturnType<typeof envFor>>;

/** Receives a job, runs its walk, and then `after` on the same services. */
const walked = <A = undefined, E = never>(
  setup: Setup,
  after?: (job: { readonly jobId: JobId; readonly executionId: string }) => Effect.Effect<A, E, Env | Db>,
) => {
  const bytes = pngBytes(`precedent:${uuid7()}`);
  const imageId = sha256(bytes);
  const jobId = JobId.make(uuid7());
  return Effect.gen(function* () {
    yield* receive({
      jobId,
      bytes,
      item: (id: ImageId) => ({ title: "A book", imageId: id }),
      policyVersionId: stubPolicyVersion.policyVersionId,
    });
    const { end, executionId } = yield* walkEnd(setup.walk ?? stubWalk, jobId);
    const stored = yield* storedOfJob(jobId);
    const later = after === undefined ? undefined : yield* after({ jobId, executionId });
    return { end, jobId, executionId, stored, later };
  }).pipe(Effect.provide(envFor(imageId, jobId, setup)));
};

const proposalRowsOf = (jobId: JobId) =>
  Effect.gen(function* () {
    const db = yield* Db;
    return yield* db.select().from(memoryProposals).where(eq(memoryProposals.jobId, jobId));
  });

const stepEvents = (stored: ReadonlyArray<{ readonly stepName: string | null; readonly type: string }>) =>
  stored.filter((s) => s.stepName === proposePrecedentStep).map((s) => s.type);

layer(freshDatabaseLayer("walk_precedent"), { timeout: 120_000 })("propose-precedent", (it) => {
  it.effect("REQ-212: the teacher's ruling on an unclear clause becomes a proposal; a rerun returns the same id", () =>
    Effect.gen(function* () {
      const { end, jobId, stored, later } = yield* walked({ cases: unclear(PRECEDENT) }, ({ jobId, executionId }) =>
        Effect.gen(function* () {
          const result = yield* proposePrecedent({ jobId, executionId, purpose: "live" });
          return { result, events: stepEvents(yield* storedOfJob(jobId)) };
        }),
      );
      assert.strictEqual(end, "decided");
      assert.isDefined(eventOf(stored, "DecisionIssued"));
      const teacherRun = eventOf(stored, "RunEnded", "decide/teacher");
      const proposed = eventOf(stored, "PrecedentProposed", proposePrecedentStep);
      if (proposed === undefined || teacherRun === undefined) return assert.fail("no proposal was recorded");
      assert.deepStrictEqual(proposed, {
        _tag: "PrecedentProposed",
        proposalId: proposed.proposalId,
        jobId,
        runId: teacherRun.runId,
        kind: KIND,
        precedent: PRECEDENT,
      });
      const rows = yield* proposalRowsOf(jobId);
      assert.deepStrictEqual(
        rows.map((row) => ({ id: row.id, kind: row.kind, producer: row.producer, content: row.content })),
        [{ id: proposed.proposalId, kind: KIND, producer: `run:${teacherRun.runId}`, content: PRECEDENT }],
      );
      // The rerun of the step body: its own event first, nothing appended.
      assert.deepStrictEqual(later?.result, { _tag: "Proposed", proposalId: proposed.proposalId });
      assert.deepStrictEqual(later?.events, ["PrecedentProposed"]);
      assert.strictEqual((yield* proposalRowsOf(jobId)).length, 1);
    }),
  );

  it.effect("REQ-213: a broken precedent part is dropped; the decision stands", () =>
    Effect.gen(function* () {
      const { end, jobId, stored, later } = yield* walked(
        { cases: unclear({ policyRef: "r1", ruling: "" }) },
        ({ jobId, executionId }) => proposePrecedent({ jobId, executionId, purpose: "live" }),
      );
      assert.strictEqual(end, "decided");
      assert.isDefined(eventOf(stored, "DecisionIssued"));
      assert.isUndefined(eventOf(stored, "PrecedentProposed"));
      assert.deepStrictEqual(stepEvents(stored), []);
      assert.strictEqual((yield* proposalRowsOf(jobId)).length, 0);
      assert.deepStrictEqual(later, { _tag: "Dropped" });
    }),
  );

  it.effect("REQ-212: a teacher ruling with no precedent proposes nothing (None)", () =>
    Effect.gen(function* () {
      const { end, jobId, stored, later } = yield* walked({}, ({ jobId, executionId }) =>
        proposePrecedent({ jobId, executionId, purpose: "live" }),
      );
      assert.strictEqual(end, "decided");
      assert.isUndefined(eventOf(stored, "PrecedentProposed"));
      assert.strictEqual((yield* proposalRowsOf(jobId)).length, 0);
      assert.deepStrictEqual(later, { _tag: "None" });
    }),
  );

  it.effect("REQ-212: a job with no kind proposes nothing (NoKind)", () =>
    Effect.gen(function* () {
      const { end, jobId, stored, later } = yield* walked(
        { cases: unclear(PRECEDENT), pack: noKindPack, walk: noKindWalk },
        ({ jobId, executionId }) => proposePrecedent({ jobId, executionId, purpose: "live" }),
      );
      assert.strictEqual(end, "decided");
      assert.isDefined(eventOf(stored, "RunEnded", "decide/teacher"));
      assert.isUndefined(eventOf(stored, "PrecedentProposed"));
      assert.strictEqual((yield* proposalRowsOf(jobId)).length, 0);
      assert.deepStrictEqual(later, { _tag: "NoKind" });
    }),
  );

  it.effect("REQ-212: a job the student decided runs no propose-precedent step", () =>
    Effect.gen(function* () {
      const { end, jobId, stored } = yield* walked({ cases: unclear(PRECEDENT), earned: [KIND] });
      assert.strictEqual(end, "decided");
      assert.isDefined(eventOf(stored, "RunEnded", "decide/student"));
      assert.isUndefined(eventOf(stored, "RunEnded", "decide/teacher"));
      assert.deepStrictEqual(stepEvents(stored), []);
      assert.strictEqual((yield* proposalRowsOf(jobId)).length, 0);
    }),
  );

  it.effect(
    "INV-12: a teacher run reads a committed precedent only when its bundle pins that version or a later one",
    () =>
      Effect.gen(function* () {
        const db = yield* Db;
        const [top] = yield* db.select({ n: max(memoryVersions.number) }).from(memoryVersions);
        const older = yield* insertMemoryVersion(db, { number: (top?.n ?? 0) + 1, workingDay: WorkingDay.make(3) });
        const proposalId = yield* propose({
          jobId: JobId.make(uuid7()),
          runId: RunId.make(uuid7()),
          kind: KIND,
          precedent: PRECEDENT,
          key: { executionId: uuid7(), stepName: proposePrecedentStep },
        });
        const reviewer: Principal = { userId: UserId.make(uuid7()), role: "finance" };
        const reviewed = yield* reviewPrecedent({
          review: { _tag: "Review", subject: { _tag: "Precedent", proposalId }, approve: true },
          by: reviewer,
        });
        const committed = reviewed.committed;
        if (committed === undefined) return assert.fail("the approval committed nothing");

        const inputOf = (stored: ReadonlyArray<{ readonly stepName: string | null; readonly type: string }>) =>
          (eventOf(stored as never, "RunStarted", "decide/teacher") as { readonly input: { precedentIds: unknown } })
            ?.input.precedentIds;

        const pinnedOlder = yield* walked({ pinned: older });
        assert.strictEqual(pinnedOlder.end, "decided");
        assert.deepStrictEqual(inputOf(pinnedOlder.stored), []);

        const pinnedNewer = yield* walked({ pinned: committed.memoryVersionId });
        assert.strictEqual(pinnedNewer.end, "decided");
        assert.deepStrictEqual(inputOf(pinnedNewer.stored), [committed.precedentId]);
      }).pipe(Effect.provide(kernelServices)),
  );
});
