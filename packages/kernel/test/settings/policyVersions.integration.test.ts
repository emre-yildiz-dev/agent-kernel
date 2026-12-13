/**
 * An operator sends a policy version (story 36, REQ-158, REQ-270, INV-3, INV-13, INV-17), against a fresh database
 * bootstrapped with the stub pack, on the live clock, driven only through `Inbox.accept`. The Inbox runs over the live
 * `Settings.layer`, `Calendar.layer` and `Record.layer`, and the walk on a fresh in-memory engine with the scripted
 * provider, so a job's walk reads the policy version its `JobReceived` names from the database. Writes run on the live
 * clock; the walks run on the test clock, which their driver moves. The `policy` proposal
 * refusal goes through `OperatorChanges` over the same live Calendar. The tests run in order on one database.
 */
import { assert, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { events } from "@kernel/db/schema/record";
import { operatorChanges, policyVersions } from "@kernel/db/schema/settings";
import { type JobId, OperatorChangeId, type PolicyVersionId, UserId } from "@kernel/domain/ids";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Gateway } from "@kernel/kernel/gateway/Gateway";
import { PriceLists } from "@kernel/kernel/gateway/priceList";
import { Inbox } from "@kernel/kernel/inbox/Inbox";
import { Reviews } from "@kernel/kernel/memory/Reviews";
import { packLayer } from "@kernel/kernel/pack";
import { Record } from "@kernel/kernel/record/Record";
import { bootstrapDatabase } from "@kernel/kernel/settings/bootstrap";
import { UnknownSetting } from "@kernel/kernel/settings/errors";
import { OperatorChanges } from "@kernel/kernel/settings/OperatorChanges";
import { Settings, settingsOf } from "@kernel/kernel/settings/Settings";
import { type DbServices, freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { defaultReaders, RightAnswers, layer as scriptedLayer } from "@kernel/test-utils/scriptedProvider";
import { stubBundleVersion, stubModels, stubPack } from "@kernel/test-utils/stubPack";
import { and, asc, count, eq } from "drizzle-orm";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { syntheticPng } from "../inbox/fixtures.js";
import { jobMessage, principalOf, rowFor, walk } from "../inbox/support.js";
import {
  engineFor,
  eventOf,
  ladderEarning,
  memoryHolding,
  noPrices,
  sha256,
  storedOfJob,
  walkEnd,
} from "../workflows/support.js";

type Policy = (typeof stubPack.schemas.policy)["Type"];

const P1: Policy = {
  rules: [
    { id: "r1", topic: "books" },
    { id: "r3", topic: "pens" },
  ],
};
const P2: Policy = {
  rules: [
    { id: "r1", topic: "books" },
    { id: "r2", topic: "maps" },
  ],
};

/** Job A's image, sent before P1; job B's, sent after P2. */
const imageA = syntheticPng(361, 300, 300);
const imageB = syntheticPng(362, 300, 300);

/** Every decision request reads the one shared ruling (`rowFor` rules yes under `r1`). */
const SHARED = "shared-ruling";
const rows = [rowFor(sha256(imageA)), rowFor(sha256(imageB)), rowFor(sha256(new TextEncoder().encode(SHARED)), SHARED)];

const pack = packLayer(stubPack);

/** The kernel's live services over the file's database: the live Calendar, Record and Settings. */
const kernel = Gateway.layer({ mode: "simulation", scripted: scriptedLayer }).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      Record.layer,
      Settings.layer,
      PriceLists.fixed(noPrices),
      RightAnswers.inMemory(rows, { ...defaultReaders, key: () => SHARED }),
      ladderEarning([]),
      memoryHolding([]),
    ).pipe(Layer.provideMerge(Layer.mergeAll(Calendar.layer, pack))),
  ),
);

/** The Inbox and the operator-change store over the live services, with the walk on a fresh engine. */
const env = () =>
  Layer.mergeAll(Inbox.layer(walk.workflow).pipe(Layer.provide(Reviews.layer)), OperatorChanges.layer).pipe(
    Layer.provideMerge(engineFor(walk, kernel)),
  );

/** The bootstrap of a simulation database with the stub pack's references and no users. */
const bootstrap = bootstrapDatabase(
  {
    mode: "simulation",
    anchorDate: "2026-11-26",
    student: stubBundleVersion.bundle.model,
    teacher: stubModels.teacher,
    scoring: stubModels.scoring,
    prices: [],
    users: [],
  },
  Effect.succeed(0),
).pipe(Effect.provide(pack));

const operator = principalOf("operator");

/** Sends a `PolicyVersion` through the Inbox and returns what it answered. */
const send = (policy: unknown, principal = operator) =>
  Effect.gen(function* () {
    const inbox = yield* Inbox;
    return yield* inbox.accept({ _tag: "PolicyVersion", policy }, principal);
  });

/** Rows of `settings.policy_versions`, in the order they were received. */
const storedRows = Effect.gen(function* () {
  const db = yield* Db;
  return yield* db.select().from(policyVersions).orderBy(asc(policyVersions.receivedAt), asc(policyVersions.id));
});

/** `PolicyVersionStored` events, in append order. */
const storedEvents = Effect.gen(function* () {
  const db = yield* Db;
  return yield* db
    .select({ payload: events.payload, workingDay: events.workingDay })
    .from(events)
    .where(eq(events.type, "PolicyVersionStored"))
    .orderBy(asc(events.position));
});

/** How many policy versions, `PolicyVersionStored` events and `policy` operator changes the database holds. */
const policyCounts = Effect.gen(function* () {
  const db = yield* Db;
  const [versions] = yield* db.select({ n: count() }).from(policyVersions);
  const [stored] = yield* db.select({ n: count() }).from(events).where(eq(events.type, "PolicyVersionStored"));
  const [changes] = yield* db.select({ n: count() }).from(operatorChanges).where(eq(operatorChanges.setting, "policy"));
  return { versions: versions?.n ?? -1, events: stored?.n ?? -1, changes: changes?.n ?? -1 };
});

/** The bootstrap's `policy` operator change: the fixture policy (REQ-270). */
const fixtureChangeId = Effect.gen(function* () {
  const db = yield* Db;
  const rows = yield* db
    .select({ id: operatorChanges.id })
    .from(operatorChanges)
    .where(and(eq(operatorChanges.setting, "policy"), eq(operatorChanges.proposer, "bootstrap")))
    .orderBy(asc(operatorChanges.proposedAt));
  const first = rows[0];
  if (first === undefined) return assert.fail("the bootstrap wrote no policy change");
  return first.id as PolicyVersionId;
});

/** The submitter's `Job` through the Inbox; returns the minted job id. */
const submit = (bytes: Uint8Array) =>
  Effect.gen(function* () {
    const inbox = yield* Inbox;
    const { jobId } = yield* inbox.accept(jobMessage(bytes), principalOf("employee"));
    if (jobId === undefined) return assert.fail("the Inbox answered no job id");
    return jobId as JobId;
  });

/** The policy version the job's `JobReceived` names. */
const receivedPolicyOf = (jobId: JobId) =>
  Effect.gen(function* () {
    const received = eventOf(yield* storedOfJob(jobId), "JobReceived");
    if (received === undefined) return assert.fail("no JobReceived");
    return received.policyVersionId;
  });

layer(freshDatabaseLayer("policy_versions_story36"), { timeout: 120_000 })("A policy version (story 36)", (it) => {
  const real = <A, E>(name: string, body: () => Effect.Effect<A, E, DbServices>) =>
    it.effect(name, () => TestClock.withLive(body()));

  real("REQ-270: on a freshly bootstrapped database the policy is the fixture operator change", () =>
    Effect.gen(function* () {
      const outcome = yield* bootstrap;
      assert.strictEqual(outcome._tag, "Seeded");
      const settings = yield* settingsOf<typeof stubPack>();
      const current = yield* settings.policy;
      assert.strictEqual(current.policyVersionId, yield* fixtureChangeId);
      assert.deepStrictEqual(current.policy, stubPack.defaults.policy);
      assert.deepStrictEqual(yield* policyCounts, { versions: 0, events: 0, changes: 1 });
    }).pipe(Effect.provide(env())),
  );

  real("INV-17: a PolicyVersion from an employee or finance is refused by role, and stores nothing", () =>
    Effect.gen(function* () {
      const before = yield* policyCounts;
      for (const role of ["employee", "finance"] as const) {
        const refused = yield* Effect.flip(send(P1, principalOf(role)));
        assert.strictEqual(refused._tag, "RoleRefused");
      }
      assert.deepStrictEqual(yield* policyCounts, before);
    }).pipe(Effect.provide(env())),
  );

  real("INV-3: a policy that fails the pack's policy Schema is refused, and stores nothing", () =>
    Effect.gen(function* () {
      const before = yield* policyCounts;
      for (const bad of [{ rules: [] }, { rules: [{ id: "", topic: "books" }] }, "a policy"]) {
        const refused = yield* Effect.flip(send(bad));
        assert.strictEqual(refused._tag, "MessageRefused");
      }
      assert.deepStrictEqual(yield* policyCounts, before);
    }).pipe(Effect.provide(env())),
  );

  // The walk's driver moves the test clock, so this test runs on it; each send runs on the live clock, so
  // `received_at` orders the versions as they were sent.
  it.effect(
    "REQ-158: two versions are stored with their events, each read returns the last sent, jobs name theirs",
    () =>
      Effect.gen(function* () {
        const settings = yield* settingsOf<typeof stubPack>();
        const calendar = yield* Calendar;
        const fixture = yield* fixtureChangeId;

        // Job A, before any version is sent, names the fixture change and walks under it.
        const jobA = yield* submit(imageA);
        assert.strictEqual(yield* receivedPolicyOf(jobA), fixture);
        assert.strictEqual((yield* walkEnd(walk, jobA)).end, "decided");

        // First version. A sender named in the payload is dropped: the principal is the argument (INV-17).
        const forged = UserId.make(Bun.randomUUIDv7());
        const inbox = yield* Inbox;
        assert.deepStrictEqual(
          yield* TestClock.withLive(
            inbox.accept({ _tag: "PolicyVersion", policy: P1, sentBy: forged, by: forged }, operator),
          ),
          {},
        );
        const [first] = yield* storedRows;
        if (first === undefined) return assert.fail("no policy version stored");
        assert.deepStrictEqual(first.content, P1);
        assert.strictEqual(first.sentBy, `user:${operator.userId}`);
        assert.strictEqual(first.workingDay, yield* calendar.workingDay);
        const afterP1 = yield* settings.policy;
        assert.strictEqual<string>(afterP1.policyVersionId, first.id);
        assert.deepStrictEqual(afterP1.policy, P1);
        assert.strictEqual(afterP1.storedAt.epochMilliseconds, first.receivedAt.getTime());

        // Second version.
        assert.deepStrictEqual(yield* TestClock.withLive(send(P2)), {});
        const stored = yield* storedRows;
        assert.strictEqual(stored.length, 2);
        const second = stored[1];
        if (second === undefined) return assert.fail("the second version was not stored");
        assert.deepStrictEqual(second.content, P2);
        const afterP2 = yield* settings.policy;
        assert.strictEqual<string>(afterP2.policyVersionId, second.id);
        assert.deepStrictEqual(afterP2.policy, P2);

        // One event per version, by the principal, with the row's id and content, on the Calendar's working day.
        const appended = yield* storedEvents;
        assert.deepStrictEqual(
          appended.map((e) => e.payload),
          [
            { _tag: "PolicyVersionStored", policyVersionId: first.id, by: operator.userId, policy: P1 },
            { _tag: "PolicyVersionStored", policyVersionId: second.id, by: operator.userId, policy: P2 },
          ],
        );
        for (const e of appended) assert.strictEqual(e.workingDay, first.workingDay);

        // Every version resolves by its id, the bootstrap's fixture included.
        assert.deepStrictEqual((yield* settings.policyVersion(first.id as PolicyVersionId)).policy, P1);
        assert.deepStrictEqual((yield* settings.policyVersion(second.id as PolicyVersionId)).policy, P2);
        const seeded = yield* settings.policyVersion(fixture);
        assert.strictEqual(seeded.policyVersionId, fixture);
        assert.deepStrictEqual(seeded.policy, stubPack.defaults.policy);

        // Job B, after P2, names P2, and its walk runs to its end reading P2.
        const jobB = yield* submit(imageB);
        assert.strictEqual<string>(yield* receivedPolicyOf(jobB), second.id);
        assert.strictEqual((yield* walkEnd(walk, jobB)).end, "decided");
        const decisionRuns = (yield* storedOfJob(jobB)).filter(
          (s) => s.type === "RunStarted" && s.stepName?.startsWith("decide/") === true,
        );
        assert.isAbove(decisionRuns.length, 0);
        for (const run of decisionRuns) {
          const input = (run.event as { readonly input: { readonly policyVersionId: string } }).input;
          assert.strictEqual(input.policyVersionId, second.id);
        }
        // Job A's decision run read the fixture.
        const runA = (yield* storedOfJob(jobA)).find((s) => s.type === "RunStarted" && s.stepName === "decide/teacher");
        assert.strictEqual(
          (runA?.event as { readonly input: { readonly policyVersionId: string } } | undefined)?.input.policyVersionId,
          fixture,
        );
      }).pipe(Effect.provide(env())),
  );

  real("INV-13: a person's policy proposal is refused as UnknownSetting; the stored version keeps serving", () =>
    Effect.gen(function* () {
      const store = yield* OperatorChanges;
      const settings = yield* settingsOf<typeof stubPack>();
      const before = yield* policyCounts;
      const refused = yield* Effect.flip(
        store.propose({ setting: "policy", value: P1, who: operator.userId, why: "one writer" }),
      );
      assert.instanceOf(refused, UnknownSetting);
      const workingDay = yield* Effect.flip(
        store.propose({ setting: "workingDay", value: 4, who: operator.userId, why: "one writer" }),
      );
      assert.strictEqual(refused._tag, workingDay._tag);
      assert.deepStrictEqual(yield* policyCounts, before);

      // A person's `policy` row that reached the table some other way is refused at apply too, and stays unapplied.
      const db = yield* Db;
      const strayId = Bun.randomUUIDv7();
      yield* db.insert(operatorChanges).values({
        id: strayId,
        setting: "policy",
        value: P1,
        proposer: `user:${operator.userId}`,
        why: "stray",
        loosens: false,
        workingDay: 0,
      });
      assert.instanceOf(yield* Effect.flip(store.apply(OperatorChangeId.make(strayId))), UnknownSetting);
      const [stray] = yield* db.select().from(operatorChanges).where(eq(operatorChanges.id, strayId));
      assert.isNull(stray?.appliedAt);
      const withStray = { ...before, changes: before.changes + 1 };

      // The bootstrap's own `policy` proposal still applies; it never outranks a stored version.
      const { changeId } = yield* store.propose({ setting: "policy", value: P1, who: "bootstrap", why: "seed again" });
      yield* store.apply(changeId);
      assert.deepStrictEqual(yield* policyCounts, { ...withStray, changes: withStray.changes + 1 });
      assert.deepStrictEqual((yield* settings.policy).policy, P2);
    }).pipe(Effect.provide(env())),
  );
});
