/**
 * The operator-change store, the live Settings layer and the live Calendar against fresh databases (story 23): every
 * row of the plan's I/O matrix, with the stub pack. A database's mode is fixed for its life, so simulation and live
 * mode each get a database of their own. The record refuses DELETE, so counts are scoped by change id or by a unique
 * why.
 *
 * The first `mode` change is written over `Calendar.fixed`, as the bootstrap (story 73) must: the live Calendar has no
 * mode to read until one is applied.
 */
import { assert, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { memoryVersions } from "@kernel/db/schema/memory";
import { events } from "@kernel/db/schema/record";
import { bundleVersions, confirmations, operatorChanges } from "@kernel/db/schema/settings";
import { BundleVersionId, MemoryVersionId, OperatorChangeId, PolicyVersionId, UserId } from "@kernel/domain/ids";
import { Kind, WorkingDay } from "@kernel/domain/vocabulary";
import { istanbulDate, workingDayOf } from "@kernel/domain/workingDay";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { packLayer } from "@kernel/kernel/pack";
import { RecordUnavailable } from "@kernel/kernel/record/errors";
import type { Projection } from "@kernel/kernel/record/projection";
import { projections } from "@kernel/kernel/record/projections";
import { makeRecord, Record } from "@kernel/kernel/record/Record";
import { samplingRate } from "@kernel/kernel/rules/samplingRate";
import { insertBundleVersion } from "@kernel/kernel/settings/bundleVersions";
import {
  ChangeAlreadyApplied,
  ChangeNotFound,
  ConfirmationMissing,
  SettingIsFixed,
  SettingsUnavailable,
  UnknownSetting,
  ValueRefused,
} from "@kernel/kernel/settings/errors";
import { OperatorChanges } from "@kernel/kernel/settings/OperatorChanges";
import { BundleVersionNotFound, PolicyVersionNotFound, Settings, settingsOf } from "@kernel/kernel/settings/Settings";
import { defaultSettingValues } from "@kernel/kernel/settings/SettingValues";
import { type DbServices, freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { stubBundleVersion, stubModels, stubPack } from "@kernel/test-utils/stubPack";
import { asc, count, desc, eq, sql } from "drizzle-orm";
import { Cause, Effect, Exit, Layer } from "effect";
import { TestClock } from "effect/testing";
import { signPromotion } from "./ladderEvents.js";

const uuid7 = (): string => Bun.randomUUIDv7();
const operator = UserId.make(uuid7());
const secondOperator = UserId.make(uuid7());
const uniqueWhy = (label: string) => `${label} ${uuid7()}`;

/** A projection that fails on every operator-change event, after Record inserted it. */
const failingProjection: Projection = {
  name: "failing",
  apply: (stored) => (stored.type.startsWith("OperatorChange") ? Effect.fail(new RecordUnavailable()) : Effect.void),
  clear: Effect.void,
};

/** The store, Settings and a Calendar over the file's database, with the stub pack. */
const storeLayer = (
  calendar: Layer.Layer<Calendar, never, Db>,
  projectionList: ReadonlyArray<Projection> = projections,
) => {
  const deps = Layer.mergeAll(calendar, packLayer(stubPack));
  const record = Layer.effect(Record, makeRecord(projectionList)).pipe(Layer.provide(deps));
  return Layer.mergeAll(
    OperatorChanges.layer.pipe(Layer.provide(Layer.mergeAll(record, deps))),
    Settings.layer.pipe(Layer.provide(packLayer(stubPack))),
    calendar,
  );
};

const live = storeLayer(Calendar.layer);
/** Record over the live Calendar, for the bundle writer and the ladder helpers. */
const recordLayer = Layer.effect(Record, makeRecord(projections)).pipe(
  Layer.provide(Layer.mergeAll(Calendar.layer, packLayer(stubPack))),
);
/**
 * As the bootstrap writes the first `mode` and `anchorDate`: over a fixed Calendar, since the live one has neither yet.
 * Day 0 in simulation; day 1 in live mode, the day the live Calendar gives the anchor date (INV-15).
 */
const simulationBootstrap = storeLayer(Calendar.fixed(WorkingDay.make(0)));
const liveBootstrap = storeLayer(Calendar.fixed(WorkingDay.make(1)));

/** Proposes and applies a change, returning its id. */
const set = (setting: string, value: unknown, who: UserId | "bootstrap" = operator) =>
  Effect.gen(function* () {
    const store = yield* OperatorChanges;
    const { changeId } = yield* store.propose({ setting, value, who, why: uniqueWhy(`set ${setting}`) });
    yield* store.apply(changeId);
    return changeId;
  });

const changeRow = (changeId: string) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const rows = yield* db.select().from(operatorChanges).where(eq(operatorChanges.id, changeId));
    return rows[0];
  });

const changeEvents = (changeId: string) =>
  Effect.gen(function* () {
    const db = yield* Db;
    return yield* db
      .select({ type: events.type, workingDay: events.workingDay })
      .from(events)
      .where(sql`${events.payload}->>'changeId' = ${changeId}`)
      .orderBy(asc(events.position));
  });

const rowsWithWhy = (why: string) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const [changes] = yield* db.select({ n: count() }).from(operatorChanges).where(eq(operatorChanges.why, why));
    const [appended] = yield* db.select({ n: count() }).from(events).where(sql`${events.payload}->>'why' = ${why}`);
    return { changes: changes?.n ?? -1, events: appended?.n ?? -1 };
  });

const changeCount = Effect.gen(function* () {
  const db = yield* Db;
  const [row] = yield* db.select({ n: count() }).from(operatorChanges);
  return row?.n ?? -1;
});

/** Inserts an applied `workingDay` row directly: its writer is the day-advance story, not this store. */
const storeWorkingDay = (day: number) =>
  Effect.gen(function* () {
    const db = yield* Db;
    yield* db.insert(operatorChanges).values({
      id: uuid7(),
      setting: "workingDay",
      value: day,
      proposer: `user:${operator}`,
      why: "advance the day",
      loosens: false,
      workingDay: day - 1,
      appliedAt: new Date(),
    });
  });

const isFieldFree = (error: object) => assert.deepStrictEqual(Object.keys(error), ["_tag"]);

/** The defect a failed read dies with: a `SettingsUnavailable`, nothing else. */
const assertDiesUnavailable = <A, E>(exit: Exit.Exit<A, E>) => {
  assert.isTrue(Exit.isFailure(exit));
  if (Exit.isFailure(exit)) {
    const defects = exit.cause.reasons.filter(Cause.isDieReason).map((reason) => reason.defect);
    assert.strictEqual(defects.length, 1);
    assert.instanceOf(defects[0], SettingsUnavailable);
  }
};

layer(freshDatabaseLayer("settings_fold"), { timeout: 120_000 })("simulation mode", (it) => {
  /** Runs on the real clock, as in production: `it.effect` runs on the TestClock, and fold order reads `applied_at`. */
  const real = <A, E>(name: string, body: () => Effect.Effect<A, E, DbServices>) =>
    it.effect(name, () => TestClock.withLive(body()));

  real("REQ-129: no applied mode is a defect of the live Calendar", () =>
    Effect.gen(function* () {
      const calendar = yield* Calendar;
      assertDiesUnavailable(yield* Effect.exit(calendar.workingDay));
    }).pipe(Effect.provide(Calendar.layer)),
  );

  real("REQ-129: simulation mode reads 0 with no working-day row, then the stored working day", () =>
    Effect.gen(function* () {
      yield* set("mode", "simulation", "bootstrap").pipe(Effect.provide(simulationBootstrap));
      const day = Calendar.use((calendar) => calendar.workingDay);
      assert.strictEqual(yield* day.pipe(Effect.provide(Calendar.layer)), 0);
      yield* storeWorkingDay(7);
      assert.strictEqual(yield* day.pipe(Effect.provide(Calendar.layer)), 7);
    }),
  );

  real("a second mode or anchor date is refused once one is applied", () =>
    Effect.gen(function* () {
      const store = yield* OperatorChanges;
      const error = yield* Effect.flip(
        store.propose({ setting: "mode", value: "live", who: operator, why: uniqueWhy("mode") }),
      );
      assert.instanceOf(error, SettingIsFixed);
      isFieldFree(error);
      // A chosen anchor in simulation; the simulated working day stays the stored one.
      const pending = yield* store.propose({
        setting: "anchorDate",
        value: "2026-11-27",
        who: "bootstrap",
        why: uniqueWhy("anchor"),
      });
      yield* set("anchorDate", "2026-11-26", "bootstrap");
      assert.instanceOf(
        yield* Effect.flip(
          store.propose({ setting: "anchorDate", value: "2026-12-01", who: operator, why: uniqueWhy("anchor") }),
        ),
        SettingIsFixed,
      );
      assert.instanceOf(yield* Effect.flip(store.apply(pending.changeId)), SettingIsFixed);
      assert.isNull((yield* changeRow(pending.changeId))?.appliedAt);
      assert.strictEqual(yield* Calendar.use((calendar) => calendar.workingDay), 7);
    }).pipe(Effect.provide(live)),
  );

  real("REQ-128: a tightening change is stored with who, when and why, applied, and folded", () =>
    Effect.gen(function* () {
      const store = yield* OperatorChanges;
      const settings = yield* Settings;
      assert.strictEqual((yield* settings.values).intakeThreshold, defaultSettingValues.intakeThreshold);
      const why = uniqueWhy("x");
      const before = Date.now();
      const proposed = yield* store.propose({ setting: "intakeThreshold", value: 0.9, who: operator, why });
      assert.isFalse(proposed.loosens);
      yield* store.apply(proposed.changeId);
      const after = Date.now();

      const row = yield* changeRow(proposed.changeId);
      assert.strictEqual(row?.proposer, `user:${operator}`);
      assert.strictEqual(row?.why, why);
      assert.strictEqual(row?.value, 0.9);
      assert.isFalse(row?.loosens);
      assert.strictEqual(row?.workingDay, 7);
      const proposedAt = row?.proposedAt.getTime() ?? 0;
      const appliedAt = row?.appliedAt?.getTime() ?? 0;
      assert.isTrue(before <= proposedAt && proposedAt <= appliedAt && appliedAt <= after);

      const values = yield* settings.values;
      assert.strictEqual(values.intakeThreshold, 0.9);
      assert.deepStrictEqual({ ...values, intakeThreshold: 0.8 }, defaultSettingValues);
      // INV-15: both events carry the Calendar's working day.
      assert.deepStrictEqual(yield* changeEvents(proposed.changeId), [
        { type: "OperatorChangeProposed", workingDay: 7 },
        { type: "OperatorChangeApplied", workingDay: 7 },
      ]);
    }).pipe(Effect.provide(live)),
  );

  real("REQ-128: a loosening change is stored unapplied and refused until a second person confirms", () =>
    Effect.gen(function* () {
      const store = yield* OperatorChanges;
      const settings = yield* Settings;
      const proposed = yield* store.propose({
        setting: "intakeThreshold",
        value: 0.5,
        who: operator,
        why: uniqueWhy("lower"),
      });
      assert.isTrue(proposed.loosens);
      const row = yield* changeRow(proposed.changeId);
      assert.isTrue(row?.loosens);
      assert.isNull(row?.appliedAt);

      const error = yield* Effect.flip(store.apply(proposed.changeId));
      assert.instanceOf(error, ConfirmationMissing);
      isFieldFree(error);
      assert.isNull((yield* changeRow(proposed.changeId))?.appliedAt);
      assert.strictEqual((yield* settings.values).intakeThreshold, 0.9);
      assert.deepStrictEqual(
        (yield* changeEvents(proposed.changeId)).map((e) => e.type),
        ["OperatorChangeProposed"],
      );

      // Story 60 writes the confirmation; here it is inserted directly.
      const db = yield* Db;
      yield* db.insert(confirmations).values({
        changeId: proposed.changeId,
        proposer: `user:${operator}`,
        confirmer: `user:${secondOperator}`,
        why: "agreed",
      });
      yield* store.apply(proposed.changeId);
      assert.strictEqual((yield* settings.values).intakeThreshold, 0.5);
    }).pipe(Effect.provide(live)),
  );

  real(
    "REQ-128: raising the queue capacity from its default tightens and applies with one person; so does naming a kind",
    () =>
      Effect.gen(function* () {
        const store = yield* OperatorChanges;
        const raised = yield* store.propose({
          setting: "queueCapacity",
          value: 200,
          who: operator,
          why: uniqueWhy("raise"),
        });
        assert.isFalse(raised.loosens);
        yield* store.apply(raised.changeId);
        assert.strictEqual((yield* (yield* Settings).values).queueCapacity, 200);
        const named = yield* store.propose({
          setting: "kindsBeingEarned",
          value: ["kind-a"],
          who: operator,
          why: uniqueWhy("name"),
        });
        assert.isFalse(named.loosens);
        yield* store.apply(named.changeId);
        assert.deepStrictEqual((yield* (yield* Settings).values).kindsBeingEarned, [Kind.make("kind-a")]);
      }).pipe(Effect.provide(live)),
  );

  real(
    "REQ-128: an unknown name, the working day, a value failing the field's Schema or an empty why stores nothing",
    () =>
      Effect.gen(function* () {
        const store = yield* OperatorChanges;
        const before = yield* changeCount;
        const propose = (setting: string, value: unknown) =>
          Effect.flip(store.propose({ setting, value, who: operator, why: uniqueWhy("bad") }));
        const unknown = yield* propose("nope", 1);
        assert.instanceOf(unknown, UnknownSetting);
        isFieldFree(unknown);
        assert.instanceOf(yield* propose("workingDay", 3), UnknownSetting);
        const refused = yield* propose("intakeThreshold", 1.5);
        assert.instanceOf(refused, ValueRefused);
        isFieldFree(refused);
        assert.instanceOf(yield* propose("queueCapacity", "ninety"), ValueRefused);
        assert.instanceOf(yield* propose("teacherModel", { provider: "nowhere", modelId: "m" }), ValueRefused);
        assert.instanceOf(yield* propose("mode", "dream"), ValueRefused);
        // One writer (story 36): a person's `policy` proposal is refused by name; the bootstrap's is still checked.
        assert.instanceOf(yield* propose("policy", stubPack.defaults.policy), UnknownSetting);
        assert.instanceOf(
          yield* Effect.flip(store.propose({ setting: "policy", value: { rules: [] }, who: "bootstrap", why: "bad" })),
          ValueRefused,
        );
        assert.instanceOf(yield* propose("anchorDate", "2026-02-30"), ValueRefused);
        const noWhy = yield* Effect.flip(
          store.propose({ setting: "queueCapacity", value: 100, who: operator, why: "" }),
        );
        assert.instanceOf(noWhy, ValueRefused);
        assert.strictEqual(yield* changeCount, before);
      }).pipe(Effect.provide(live)),
  );

  real("REQ-463: burn-in steps that do not ascend are refused; the old value stays and the rate still answers", () =>
    Effect.gen(function* () {
      const store = yield* OperatorChanges;
      const why = uniqueWhy("burn-in");
      const error = yield* Effect.flip(
        store.propose({
          setting: "burnIn",
          value: {
            steps: [
              { untilJudged: 300, percent: 25 },
              { untilJudged: 200, percent: 10 },
            ],
            thenPercent: 5,
          },
          who: operator,
          why,
        }),
      );
      assert.instanceOf(error, ValueRefused);
      assert.deepStrictEqual(yield* rowsWithWhy(why), { changes: 0, events: 0 });
      const burnIn = (yield* (yield* Settings).values).burnIn;
      assert.deepStrictEqual(burnIn, defaultSettingValues.burnIn);
      assert.strictEqual(samplingRate(burnIn, 0), 25);
      assert.strictEqual(samplingRate(burnIn, 450), 10);
    }).pipe(Effect.provide(live)),
  );

  real("REQ-272: a propose whose event append fails leaves no row and no event", () =>
    Effect.gen(function* () {
      const store = yield* OperatorChanges;
      const why = uniqueWhy("fails");
      const error = yield* Effect.flip(store.propose({ setting: "intakeThreshold", value: 0.95, who: operator, why }));
      assert.instanceOf(error, RecordUnavailable);
      isFieldFree(error);
      assert.deepStrictEqual(yield* rowsWithWhy(why), { changes: 0, events: 0 });
    }).pipe(Effect.provide(storeLayer(Calendar.layer, [...projections, failingProjection]))),
  );

  real("REQ-272: an apply whose event append fails leaves the change unapplied and no Applied event", () =>
    Effect.gen(function* () {
      const proposed = yield* OperatorChanges.use((store) =>
        store.propose({ setting: "intakeThreshold", value: 0.95, who: operator, why: uniqueWhy("apply fails") }),
      ).pipe(Effect.provide(live));
      const error = yield* OperatorChanges.use((store) => store.apply(proposed.changeId)).pipe(
        Effect.flip,
        Effect.provide(storeLayer(Calendar.layer, [...projections, failingProjection])),
      );
      assert.instanceOf(error, RecordUnavailable);
      assert.isNull((yield* changeRow(proposed.changeId))?.appliedAt);
      assert.deepStrictEqual(
        (yield* changeEvents(proposed.changeId)).map((e) => e.type),
        ["OperatorChangeProposed"],
      );
      assert.strictEqual((yield* Settings.use((s) => s.values).pipe(Effect.provide(live))).intakeThreshold, 0.5);
    }),
  );

  real("apply refuses a missing change and one already applied", () =>
    Effect.gen(function* () {
      const store = yield* OperatorChanges;
      const missing = yield* Effect.flip(store.apply(OperatorChangeId.make(uuid7())));
      assert.instanceOf(missing, ChangeNotFound);
      isFieldFree(missing);
      const changeId = yield* set("watchdogMinutes", 5);
      const again = yield* Effect.flip(store.apply(changeId));
      assert.instanceOf(again, ChangeAlreadyApplied);
      isFieldFree(again);
    }).pipe(Effect.provide(live)),
  );

  real("models come from the three model settings; a missing one is a defect", () =>
    Effect.gen(function* () {
      const settings = yield* Settings;
      assertDiesUnavailable(yield* Effect.exit(settings.models));
      yield* set("teacherModel", stubModels.teacher);
      yield* set("scoringModel", stubModels.scoring);
      assertDiesUnavailable(yield* Effect.exit(settings.models));
      yield* set("analystModel", stubModels.analyst);
      assert.deepStrictEqual(yield* settings.models, stubModels);
      yield* set("teacherModel", { provider: "bedrock", modelId: "teacher-2" });
      assert.deepStrictEqual((yield* settings.models).teacher, { provider: "bedrock", modelId: "teacher-2" });
    }).pipe(Effect.provide(live)),
  );

  real("the policy is the latest applied policy change, read with the pack's policy Schema", () =>
    Effect.gen(function* () {
      const settings = yield* settingsOf<typeof stubPack>();
      assertDiesUnavailable(yield* Effect.exit(settings.policy));
      // Only the bootstrap proposes `policy` (story 36).
      const first = yield* set("policy", stubPack.defaults.policy, "bootstrap");
      const second = yield* set("policy", { rules: [{ id: "r2", topic: "maps" }] }, "bootstrap");
      const current = yield* settings.policy;
      assert.strictEqual<string>(current.policyVersionId, second);
      assert.deepStrictEqual(current.policy, { rules: [{ id: "r2", topic: "maps" }] });
      const row = yield* changeRow(second);
      assert.strictEqual(current.storedAt.epochMilliseconds, row?.appliedAt?.getTime());
      const old = yield* settings.policyVersion(PolicyVersionId.make(first));
      assert.deepStrictEqual(old.policy, stubPack.defaults.policy);
      const notFound = yield* Effect.flip(settings.policyVersion(PolicyVersionId.make(uuid7())));
      assert.instanceOf(notFound, PolicyVersionNotFound);
    }).pipe(Effect.provide(live)),
  );

  real("the live bundle is the latest signed promotion's version, else the bootstrap's published one (REQ-180)", () =>
    Effect.gen(function* () {
      const db = yield* Db;
      const settings = yield* settingsOf<typeof stubPack>();
      assertDiesUnavailable(yield* Effect.exit(settings.liveBundle));

      const memoryVersionId = MemoryVersionId.make(uuid7());
      yield* db.insert(memoryVersions).values({ id: memoryVersionId, number: 1, workingDay: 7 });
      const content = { ...stubBundleVersion.bundle, memoryVersionId };
      // A row with no event of its own, numbered lowest-but-one: only the record names a live version, so with no
      // bootstrap event nothing is live, whatever rows exist.
      const changeId = uuid7();
      yield* db.insert(operatorChanges).values({
        id: changeId,
        setting: "bundle",
        value: {},
        proposer: `user:${operator}`,
        why: "publish",
        loosens: false,
        workingDay: 7,
      });
      const second = uuid7();
      yield* db.insert(bundleVersions).values({
        id: second,
        number: 2,
        memoryVersionId,
        changeId,
        content: { ...content, values: { limit: 20, threshold: 0.8 } },
      });
      assertDiesUnavailable(yield* Effect.exit(settings.liveBundle));
      // Version 1 as the bootstrap writes it, with its `BundleVersionPublished` by `bootstrap`.
      const first = yield* insertBundleVersion({ number: 1, memoryVersionId, content });

      const seeded = yield* settings.liveBundle;
      assert.strictEqual(seeded.bundleVersionId, first);
      assert.deepStrictEqual(seeded.bundle, content);
      assert.isUndefined(seeded.pairs);
      const [firstRow] = yield* db.select().from(bundleVersions).where(eq(bundleVersions.id, first));
      assert.strictEqual(seeded.approvedAt.epochMilliseconds, firstRow?.publishedAt.getTime());

      // The live version is read from the record's latest `PromotionSigned`, never from `settings.promotions`.
      yield* signPromotion(second, ["kind-a"]);
      const promoted = yield* settings.liveBundle;
      assert.strictEqual<string>(promoted.bundleVersionId, second);
      assert.deepStrictEqual(promoted.bundle.values, { limit: 20, threshold: 0.8 });
      const [signed] = yield* db
        .select({ recordedAt: events.recordedAt })
        .from(events)
        .where(eq(events.type, "PromotionSigned"))
        .orderBy(desc(events.position))
        .limit(1);
      assert.strictEqual(promoted.approvedAt.epochMilliseconds, signed?.recordedAt.getTime());

      assert.strictEqual((yield* settings.bundleVersion(first)).bundleVersionId, first);
      assert.strictEqual(
        (yield* settings.bundleVersion(BundleVersionId.make(second))).approvedAt.epochMilliseconds,
        signed?.recordedAt.getTime(),
      );
      const notFound = yield* Effect.flip(settings.bundleVersion(BundleVersionId.make(uuid7())));
      assert.instanceOf(notFound, BundleVersionNotFound);
    }).pipe(Effect.provide(Layer.mergeAll(live, recordLayer, packLayer(stubPack)))),
  );
  real("apply judges a change again: one that tightened when proposed but loosens now needs a second person", () =>
    Effect.gen(function* () {
      const store = yield* OperatorChanges;
      const settings = yield* Settings;
      yield* set("intakeThreshold", 0.8);
      const proposed = yield* store.propose({
        setting: "intakeThreshold",
        value: 0.85,
        who: operator,
        why: uniqueWhy("tighten"),
      });
      assert.isFalse(proposed.loosens);
      yield* set("intakeThreshold", 0.95);
      const error = yield* Effect.flip(store.apply(proposed.changeId));
      assert.instanceOf(error, ConfirmationMissing);
      assert.isNull((yield* changeRow(proposed.changeId))?.appliedAt);
      assert.strictEqual((yield* settings.values).intakeThreshold, 0.95);
    }).pipe(Effect.provide(live)),
  );

  real("apply refuses a row of a name propose does not accept, and marks nothing applied", () =>
    Effect.gen(function* () {
      const store = yield* OperatorChanges;
      const db = yield* Db;
      for (const setting of ["workingDay", "publishBundle"]) {
        const changeId = OperatorChangeId.make(uuid7());
        yield* db.insert(operatorChanges).values({
          id: changeId,
          setting,
          value: 9,
          proposer: `user:${operator}`,
          why: "not this store's",
          loosens: false,
          workingDay: 7,
        });
        const error = yield* Effect.flip(store.apply(changeId));
        assert.instanceOf(error, UnknownSetting);
        assert.isNull((yield* changeRow(changeId))?.appliedAt);
        assert.deepStrictEqual(yield* changeEvents(changeId), []);
      }
      assert.strictEqual(yield* Calendar.use((calendar) => calendar.workingDay), 7);
    }).pipe(Effect.provide(live)),
  );
});

layer(freshDatabaseLayer("settings_fold"), { timeout: 120_000 })("live mode", (it) => {
  /** Runs on the real clock, as in production: `it.effect` runs on the TestClock, and fold order reads `applied_at`. */
  const real = <A, E>(name: string, body: () => Effect.Effect<A, E, DbServices>) =>
    it.effect(name, () => TestClock.withLive(body()));

  real("REQ-129, REQ-475: live mode counts from the applied anchor date, and events carry the day", () =>
    Effect.gen(function* () {
      const workingDay = Calendar.use((calendar) => calendar.workingDay).pipe(Effect.provide(Calendar.layer));
      const modeId = yield* set("mode", "live", "bootstrap").pipe(Effect.provide(liveBootstrap));
      // A live database with a mode and no anchor yet: a defect.
      assertDiesUnavailable(yield* Effect.exit(workingDay));
      const anchorDate = istanbulDate(new Date());
      const anchorId = yield* set("anchorDate", anchorDate, "bootstrap").pipe(Effect.provide(liveBootstrap));
      // The bootstrap's writes carry day 1, the day the live Calendar gives the anchor date (INV-15).
      for (const changeId of [modeId, anchorId]) {
        assert.deepStrictEqual(
          (yield* changeEvents(changeId)).map((e) => e.workingDay),
          [1, 1],
        );
      }

      const day = yield* workingDay;
      assert.strictEqual(day, workingDayOf(anchorDate, new Date()));
      // Anchored today: day 1, or the next Monday's number on a weekend, unless the read crossed midnight.
      assert.isTrue(day >= 1);

      const changeId = yield* set("questionsPerDay", 10).pipe(Effect.provide(live));
      assert.deepStrictEqual(
        (yield* changeEvents(changeId)).map((e) => e.workingDay),
        [day, day],
      );
      assert.strictEqual((yield* changeRow(changeId))?.workingDay, day);
    }),
  );
});

layer(freshDatabaseLayer("settings_fold"), { timeout: 120_000 })("live mode, bootstrapped earlier", (it) => {
  it.effect("REQ-475: day 1 is the applied anchor date, not the time of the read", () =>
    TestClock.withLive(
      Effect.gen(function* () {
        const db = yield* Db;
        const bootstrapAt = new Date("2026-11-02T09:00:00Z"); // a Monday
        const anchorDate = "2026-11-02";
        for (const [setting, value] of [
          ["mode", "live"],
          ["anchorDate", anchorDate],
        ] as const) {
          yield* db.insert(operatorChanges).values({
            id: uuid7(),
            setting,
            value,
            proposer: "bootstrap",
            why: "bootstrap",
            loosens: false,
            workingDay: 1,
            proposedAt: bootstrapAt,
            appliedAt: bootstrapAt,
          });
        }
        const day = yield* Calendar.use((calendar) => calendar.workingDay).pipe(Effect.provide(Calendar.layer));
        assert.strictEqual(day, workingDayOf(anchorDate, new Date()));
        assert.isTrue(day > 1);
      }),
    ),
  );
});
