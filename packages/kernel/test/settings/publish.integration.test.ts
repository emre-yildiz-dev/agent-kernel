/**
 * Publishing a bundle version (story 48) against fresh databases seeded by the real bootstrap: REQ-178 (a new version
 * with its applied `bundle` change, through `Inbox.accept`), a model change is a new version, REQ-179 (an example
 * without an agreeing verdict), REQ-473 (the receipt pack's limit in another currency), REQ-507 (pairs resolved at
 * publication), the draft refusals, and REQ-180 (the bootstrap's version is live until a `PromotionSigned`, read from
 * the record). Example jobs are written through Record as the walk and the verdict handler would leave them.
 */
import { assert, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { memoryVersions } from "@kernel/db/schema/memory";
import { events } from "@kernel/db/schema/record";
import { bundleVersions, operatorChanges } from "@kernel/db/schema/settings";
import type { Principal } from "@kernel/domain/api/session";
import { MemoryVersionId, UserId } from "@kernel/domain/ids";
import type { ModelReference } from "@kernel/domain/vocabulary";
import { WorkflowTestLive } from "@kernel/durable/testing";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Inbox } from "@kernel/kernel/inbox/Inbox";
import { Reviews } from "@kernel/kernel/memory/Reviews";
import { packLayer } from "@kernel/kernel/pack";
import { Record } from "@kernel/kernel/record/Record";
import { type BootstrapInput, bootstrapDatabase } from "@kernel/kernel/settings/bootstrap";
import { publishBundleVersion } from "@kernel/kernel/settings/bundleVersions";
import { Settings, settingsOf } from "@kernel/kernel/settings/Settings";
import { walkOf } from "@kernel/kernel/workflows/walk";
import { type DbServices, freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { receiptPack } from "@kernel/test-utils/receiptPack";
import { stubPack } from "@kernel/test-utils/stubPack";
import { asc, count, eq, sql } from "drizzle-orm";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { writeJob } from "./exampleJobs.js";
import { signPromotion } from "./ladderEvents.js";

const uuid7 = (): string => Bun.randomUUIDv7();
const ref = (modelId: string): ModelReference => ({ provider: "scripted", modelId });

const bootstrapInput = (student: ModelReference): BootstrapInput => ({
  mode: "simulation",
  anchorDate: "2026-11-26",
  student,
  teacher: ref("teacher"),
  scoring: ref("scoring"),
  prices: [student, ref("teacher"), ref("scoring")].map((reference) => ({
    ...reference,
    inputMicroUsdPerMillion: 1,
    outputMicroUsdPerMillion: 1,
    maxOutputTokens: 1_000_000,
  })),
  users: [],
});

/** The real bootstrap with `pack`, seeding no users. */
const bootstrapWith = (pack: typeof stubPack | typeof receiptPack) =>
  bootstrapDatabase(bootstrapInput(ref("student-1")), Effect.succeed(0)).pipe(Effect.provide(packLayer(pack)));

const operator: Principal = { userId: UserId.make(uuid7()), role: "operator" };

/** Record, Settings, the Calendar and the Inbox over the file's database, with the stub pack. */
const services = Layer.mergeAll(Record.layer, Settings.layer).pipe(
  Layer.provideMerge(Layer.mergeAll(Calendar.layer, packLayer(stubPack))),
);
const env = Layer.mergeAll(
  Inbox.layer(walkOf(stubPack).workflow).pipe(
    Layer.provide(Reviews.layer),
    Layer.provide(Layer.mergeAll(services, WorkflowTestLive)),
  ),
  services,
);

const n = (rows: ReadonlyArray<{ readonly n: number }>) => rows[0]?.n ?? -1;

/** What a refusal must leave unchanged. */
const counts = Effect.gen(function* () {
  const db = yield* Db;
  return {
    versions: n(yield* db.select({ n: count() }).from(bundleVersions)),
    changes: n(yield* db.select({ n: count() }).from(operatorChanges)),
    events: n(yield* db.select({ n: count() }).from(events)),
  };
});

const versionRow = (number: number) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const [row] = yield* db.select().from(bundleVersions).where(eq(bundleVersions.number, number));
    return row;
  });

/** The bootstrap's version 1 and the memory version it pins. */
const seeded = Effect.gen(function* () {
  const row = yield* versionRow(1);
  if (row === undefined) return assert.fail("no version 1");
  return row;
});

/** A draft over the seeded version's memory, with the stub's instructions and values. */
const draftOf = (
  memoryVersionId: string,
  overrides: { readonly [key: string]: unknown } = {},
): { readonly [key: string]: unknown } => ({
  model: ref("student-1"),
  memoryVersionId,
  instructions: stubPack.defaults.instructions,
  examples: [],
  values: stubPack.defaults.bundleValues,
  ...overrides,
});

const publish = (bundle: unknown, why = `publish ${uuid7()}`) =>
  Effect.gen(function* () {
    const inbox = yield* Inbox;
    return yield* inbox.accept({ _tag: "PublishBundle", bundle, why }, operator);
  });

/** Publishes and asserts the refusal's tag and that nothing was written. */
const refused = (bundle: unknown, tag: string) =>
  Effect.gen(function* () {
    const before = yield* counts;
    const error = yield* Effect.flip(publish(bundle));
    assert.strictEqual(error._tag, tag);
    assert.deepStrictEqual(Object.keys(error), ["_tag"]);
    assert.deepStrictEqual(yield* counts, before);
  });

layer(freshDatabaseLayer("publish_stub"), { timeout: 120_000 })("publishing a bundle (stub pack)", (it) => {
  /** On the real clock: the fold order reads `applied_at`. */
  const real = <A, E>(name: string, body: () => Effect.Effect<A, E, DbServices | Layer.Success<typeof env>>) =>
    it.effect(name, () => TestClock.withLive(body().pipe(Effect.provide(env))));

  it.effect("the real bootstrap seeds the database", () => TestClock.withLive(bootstrapWith(stubPack)));

  real("REQ-180: a freshly bootstrapped database serves version 1, read from the bootstrap's own event", () =>
    Effect.gen(function* () {
      const db = yield* Db;
      const row = yield* seeded;
      const [published] = yield* db
        .select({ payload: events.payload })
        .from(events)
        .where(eq(events.type, "BundleVersionPublished"))
        .orderBy(asc(events.position));
      assert.deepStrictEqual(((published?.payload ?? {}) as { by: string; bundleVersionId: string }).by, "bootstrap");
      assert.strictEqual(((published?.payload ?? {}) as { bundleVersionId: string }).bundleVersionId, row.id);
      const live = yield* (yield* settingsOf<typeof stubPack>()).liveBundle;
      assert.strictEqual<string>(live.bundleVersionId, row.id);
      assert.deepStrictEqual(live.bundle.model, ref("student-1"));
      assert.isUndefined(live.pairs);
    }),
  );

  real("REQ-178: an operator publishes a valid draft: one new version, its change logged with who and why", () =>
    Effect.gen(function* () {
      const db = yield* Db;
      const settings = yield* settingsOf<typeof stubPack>();
      const { memoryVersionId, id: seededId } = yield* seeded;
      const before = yield* counts;
      const why = `a sharper chooser ${uuid7()}`;
      const draft = draftOf(memoryVersionId, { values: { limit: 12, threshold: 0.85 } });
      assert.deepStrictEqual(yield* publish(draft, why), {});

      const after = yield* counts;
      assert.deepStrictEqual(after, {
        versions: before.versions + 1,
        changes: before.changes + 1,
        events: before.events + 3,
      });
      const row = yield* versionRow(2);
      if (row === undefined) return assert.fail("no version 2");
      assert.deepStrictEqual(row.content, { ...draft, pairs: [] });
      assert.strictEqual(row.memoryVersionId, memoryVersionId);

      const [change] = yield* db.select().from(operatorChanges).where(eq(operatorChanges.id, row.changeId));
      assert.strictEqual(change?.setting, "bundle");
      assert.strictEqual(change?.proposer, `user:${operator.userId}`);
      assert.strictEqual(change?.why, why);
      assert.strictEqual(change?.loosens, false);
      assert.isNotNull(change?.appliedAt);
      const appended = yield* db
        .select({ type: events.type, payload: events.payload })
        .from(events)
        .where(sql`${events.position} > (SELECT max(position) - 3 FROM record.events)`)
        .orderBy(asc(events.position));
      assert.deepStrictEqual(
        appended.map((e) => e.type),
        ["OperatorChangeProposed", "OperatorChangeApplied", "BundleVersionPublished"],
      );
      assert.strictEqual(((appended[0]?.payload ?? {}) as { who: string }).who, operator.userId);
      assert.strictEqual(((appended[0]?.payload ?? {}) as { why: string }).why, why);
      const published = (appended[2]?.payload ?? {}) as { bundleVersionId: string; by: string; bundle: unknown };
      assert.strictEqual(published.bundleVersionId, row.id);
      assert.strictEqual(published.by, operator.userId);
      assert.deepStrictEqual(published.bundle, draft);

      // Publishing changes nothing live: only a signed promotion does.
      assert.strictEqual<string>((yield* settings.liveBundle).bundleVersionId, seededId);
    }),
  );

  real("AD-10: a changed model reference is a new version; the earlier version keeps its model", () =>
    Effect.gen(function* () {
      const settings = yield* settingsOf<typeof stubPack>();
      const { memoryVersionId } = yield* seeded;
      yield* publish(draftOf(memoryVersionId, { model: ref("student-2") }));
      const rows = yield* Effect.gen(function* () {
        const db = yield* Db;
        return yield* db.select().from(bundleVersions).orderBy(asc(bundleVersions.number));
      });
      const newest = rows.at(-1);
      const earlier = rows.at(-2);
      if (newest === undefined || earlier === undefined) return assert.fail("two versions expected");
      assert.strictEqual(newest.number, earlier.number + 1);
      assert.deepStrictEqual((yield* settings.bundleVersion(newest.id as never)).bundle.model, ref("student-2"));
      assert.deepStrictEqual((yield* settings.bundleVersion(earlier.id as never)).bundle.model, ref("student-1"));
    }),
  );

  real("REQ-507: two judged examples are stored as two pairs beside the two job ids", () =>
    Effect.gen(function* () {
      const settings = yield* settingsOf<typeof stubPack>();
      const { memoryVersionId } = yield* seeded;
      const first = yield* writeJob({ issue: "run", issued: "yes", verdict: "yes" });
      const second = yield* writeJob({ issue: "run", issued: "no", verdict: "no" });
      const examples = [first, second].map(({ jobId, answer }) => ({ jobId, answer }));
      yield* publish(draftOf(memoryVersionId, { examples }));
      const db = yield* Db;
      const [row] = yield* db.select().from(bundleVersions).orderBy(sql`${bundleVersions.number} desc`).limit(1);
      if (row === undefined) return assert.fail("no version");
      const version = yield* settings.bundleVersion(row.id as never);
      assert.deepStrictEqual(version.bundle.examples, examples);
      assert.deepStrictEqual(version.pairs, [
        { jobId: first.jobId, input: first.input, proposal: first.proposal },
        { jobId: second.jobId, input: second.input, proposal: second.proposal },
      ]);
    }),
  );

  real("REQ-179: an unjudged, overturned, rule-issued or handed-off example is refused; nothing is written", () =>
    Effect.gen(function* () {
      const { memoryVersionId } = yield* seeded;
      const judged = yield* writeJob({ issue: "run", verdict: "yes" });
      const cases = [
        yield* writeJob({ issue: "run" }),
        yield* writeJob({ issue: "run", issued: "yes", verdict: "no" }),
        yield* writeJob({ issue: "rule", verdict: "yes" }),
        yield* writeJob({ issue: "none", verdict: "yes" }),
      ];
      for (const job of cases) {
        const examples = [judged, job].map(({ jobId, answer }) => ({ jobId, answer }));
        yield* refused(draftOf(memoryVersionId, { examples }), "ExampleRefused");
      }
      // An answer that is not the issued outcome.
      yield* refused(draftOf(memoryVersionId, { examples: [{ jobId: judged.jobId, answer: "no" }] }), "ExampleRefused");
      // Positive control: the judged job alone is admitted.
      const before = yield* counts;
      yield* publish(draftOf(memoryVersionId, { examples: [{ jobId: judged.jobId, answer: judged.answer }] }));
      assert.strictEqual((yield* counts).versions, before.versions + 1);
    }),
  );

  real("an unknown memory version, a missing instruction, a repeated example or refused values write nothing", () =>
    Effect.gen(function* () {
      const { memoryVersionId } = yield* seeded;
      const judged = yield* writeJob({ issue: "run", verdict: "yes" });
      yield* refused(draftOf(MemoryVersionId.make(uuid7())), "ValueRefused");
      yield* refused(draftOf(memoryVersionId, { instructions: { reader: "Read." } }), "ValueRefused");
      const example = { jobId: judged.jobId, answer: judged.answer };
      yield* refused(draftOf(memoryVersionId, { examples: [example, example] }), "ValueRefused");
      // The stub pack refuses a negative limit under any policy.
      yield* refused(draftOf(memoryVersionId, { values: { limit: -1, threshold: 0.9 } }), "BundleValuesRefused");
      // Only an operator publishes (AD-17): a finance principal is refused by role, and nothing is written.
      const before = yield* counts;
      const finance: Principal = { userId: UserId.make(uuid7()), role: "finance" };
      const inbox = yield* Inbox;
      const byFinance = yield* Effect.flip(
        inbox.accept({ _tag: "PublishBundle", bundle: draftOf(memoryVersionId), why: "not mine" }, finance),
      );
      assert.strictEqual(byFinance._tag, "RoleRefused");
      assert.deepStrictEqual(yield* counts, before);
      // A draft that fails the pack's Schema never reaches the handler.
      yield* refused(draftOf(memoryVersionId, { model: "no reference" }), "MessageRefused");
    }),
  );

  real("REQ-180: after a PromotionSigned is appended, the signed version is live", () =>
    Effect.gen(function* () {
      const settings = yield* settingsOf<typeof stubPack>();
      const row = yield* versionRow(2);
      if (row === undefined) return assert.fail("no version 2");
      yield* signPromotion(row.id, ["special/r1"]);
      const live = yield* settings.liveBundle;
      assert.strictEqual<string>(live.bundleVersionId, row.id);
      assert.deepStrictEqual(live.bundle.values, { limit: 12, threshold: 0.85 });
    }),
  );
});

layer(freshDatabaseLayer("publish_receipts"), { timeout: 120_000 })("publishing a receipt bundle", (it) => {
  const receiptServices = Layer.mergeAll(Record.layer).pipe(
    Layer.provideMerge(Layer.mergeAll(Calendar.layer, packLayer(receiptPack))),
  );

  it.effect("REQ-473: a limit in a currency other than the policy's is refused; nothing is written", () =>
    TestClock.withLive(
      Effect.gen(function* () {
        yield* bootstrapWith(receiptPack);
        const db = yield* Db;
        const [memory] = yield* db.select({ id: memoryVersions.id }).from(memoryVersions);
        if (memory === undefined) return assert.fail("no memory version");
        const draft = (currency: string) => ({
          model: ref("student-1"),
          memoryVersionId: MemoryVersionId.make(memory.id),
          instructions: receiptPack.defaults.instructions,
          examples: [],
          values: { ...receiptPack.defaults.bundleValues, amountLimit: { minorUnits: 500_000, currency } },
        });
        const before = yield* counts;
        const error = yield* Effect.flip(publishBundleVersion(draft("EUR"), operator.userId, "a euro limit"));
        assert.strictEqual(error._tag, "BundleValuesRefused");
        assert.deepStrictEqual(yield* counts, before);
        // Positive control: the policy's own currency is published.
        yield* publishBundleVersion(draft("TRY"), operator.userId, "a lira limit");
        assert.strictEqual((yield* counts).versions, before.versions + 1);
      }).pipe(Effect.provide(receiptServices)),
    ),
  );
});
