/**
 * The kernel's bootstrap against fresh databases (story 73), with the stub pack: REQ-125 (the other mode refused),
 * REQ-126 (the change log), REQ-268 (memory version 1 pinned by bundle version 1), REQ-269 (defaults), REQ-303 (the
 * analyst's reference), REQ-434 (a created, migrated database with no mode), REQ-435 (a second run), REQ-474 (price
 * list versions), REQ-484 (the Calendar's reader), the advisory lock, and the rollback of a failed user insert.
 *
 * A fresh database is exactly the "exists, migrated, no mode" case of REQ-434. Users are inserted straight into
 * `auth.users`: the kernel never imports `packages/auth`. Tests run on the real clock (fold order reads `applied_at`).
 */
import { assert, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { authUsers } from "@kernel/db/schema/auth";
import { memoryPrecedents, memoryVersions } from "@kernel/db/schema/memory";
import { events } from "@kernel/db/schema/record";
import { bundleVersions, operatorChanges, priceLists } from "@kernel/db/schema/settings";
import { UserId } from "@kernel/domain/ids";
import type { Mode } from "@kernel/domain/messages/out/exports/session";
import type { ModelReference } from "@kernel/domain/vocabulary";
import { dateOfWorkingDay } from "@kernel/domain/workingDay";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { convert, type Price, PriceLists } from "@kernel/kernel/gateway/priceList";
import { packLayer } from "@kernel/kernel/pack";
import { Record } from "@kernel/kernel/record/Record";
import { loosens } from "@kernel/kernel/rules/loosens";
import { type BootstrapInput, bootstrapDatabase, type SeedUser } from "@kernel/kernel/settings/bootstrap";
import { ModeMismatch, SettingsUnavailable, UnknownSetting } from "@kernel/kernel/settings/errors";
import { OperatorChanges } from "@kernel/kernel/settings/OperatorChanges";
import { PriceListsLive } from "@kernel/kernel/settings/priceLists";
import { Settings } from "@kernel/kernel/settings/Settings";
import { defaultSettingValues, SettingValues } from "@kernel/kernel/settings/SettingValues";
import { declarationOf } from "@kernel/kernel/settings/settingNames";
import { type DbServices, freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { stubPack } from "@kernel/test-utils/stubPack";
import { asc, count, eq, sql } from "drizzle-orm";
import { Cause, Effect, Exit, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";

const ref = (modelId: string): ModelReference => ({ provider: "scripted", modelId });
const priceOf = (reference: ModelReference, input: number, output: number): Price => ({
  ...reference,
  inputMicroUsdPerMillion: input,
  outputMicroUsdPerMillion: output,
  maxOutputTokens: 1_000_000,
});

const users: ReadonlyArray<SeedUser> = [
  { name: "mert.kaya", role: "operator" },
  { name: "elif.sahin", role: "operator" },
  { name: "zeynep.arslan", role: "finance" },
  { name: "burak.celik", role: "finance" },
  { name: "ayse.demir", role: "employee" },
  { name: "can.yilmaz", role: "employee" },
];

const inputOf = (mode: Mode, anchorDate: string, label: string): BootstrapInput => {
  const student = ref(`${label}-student`);
  const teacher = ref(`${label}-teacher`);
  const scoring = ref(`${label}-scoring`);
  return {
    mode,
    anchorDate,
    student,
    teacher,
    scoring,
    prices: [priceOf(student, 250_000, 1_250_000), priceOf(teacher, 3_000_000, 15_000_000), priceOf(scoring, 1, 2)],
    users,
  };
};

/** The caller's insert of users, straight into `auth.users`, on the bootstrap's own `Db`. */
const insertUsers = Effect.gen(function* () {
  const db = yield* Db;
  let inserted = 0;
  for (const user of users) {
    const rows = yield* db
      .insert(authUsers)
      .values({ id: Bun.randomUUIDv7(), name: user.name, role: user.role, passwordHash: "not-a-real-hash" })
      .onConflictDoNothing()
      .returning({ id: authUsers.id });
    inserted += rows.length;
  }
  return inserted;
});

/** Settings values per name: 18 values, mode, anchor, three models, policy, price list and the bundle. */
const SEEDED_SETTINGS = Object.keys(SettingValues.fields).length + 8;

const pack = packLayer(stubPack);
const bootstrap = (input: BootstrapInput) => bootstrapDatabase(input, insertUsers).pipe(Effect.provide(pack));

/** Rows of each table the bootstrap writes. */
const counts = Effect.gen(function* () {
  const db = yield* Db;
  const n = (rows: ReadonlyArray<{ n: number }>) => rows[0]?.n ?? -1;
  return {
    changes: n(yield* db.select({ n: count() }).from(operatorChanges)),
    events: n(yield* db.select({ n: count() }).from(events)),
    users: n(yield* db.select({ n: count() }).from(authUsers)),
    memoryVersions: n(yield* db.select({ n: count() }).from(memoryVersions)),
    bundleVersions: n(yield* db.select({ n: count() }).from(bundleVersions)),
    priceLists: n(yield* db.select({ n: count() }).from(priceLists)),
  };
});

const liveServices = Layer.mergeAll(Settings.layer.pipe(Layer.provide(pack)), Calendar.layer, PriceListsLive);

/** The operator-change store over the live Calendar, as an operator would reach it after the bootstrap. */
const liveStore = () => {
  const deps = Layer.mergeAll(Calendar.layer, pack);
  return OperatorChanges.layer.pipe(Layer.provide(Layer.mergeAll(Record.layer.pipe(Layer.provide(deps)), deps)));
};

const assertDiesUnavailable = <A, E>(exit: Exit.Exit<A, E>) => {
  assert.isTrue(Exit.isFailure(exit));
  if (Exit.isFailure(exit)) {
    const defects = exit.cause.reasons.filter(Cause.isDieReason).map((reason) => reason.defect);
    assert.strictEqual(defects.length, 1);
    assert.instanceOf(defects[0], SettingsUnavailable);
  }
};

layer(freshDatabaseLayer("bootstrap_sim"), { timeout: 120_000 })("a simulation database", (it) => {
  const real = <A, E>(name: string, body: () => Effect.Effect<A, E, DbServices>) =>
    it.effect(name, () => TestClock.withLive(body()));
  const sim = inputOf("simulation", "2026-11-26", "sim");

  real("REQ-484: before the bootstrap the Calendar's reader dies SettingsUnavailable", () =>
    Effect.gen(function* () {
      const calendar = yield* Calendar;
      assertDiesUnavailable(yield* Effect.exit(calendar.databaseMode));
    }).pipe(Effect.provide(Calendar.layer)),
  );

  real("REQ-434: a created, migrated database with no mode is seeded once", () =>
    Effect.gen(function* () {
      const outcome = yield* bootstrap(sim);
      assert.deepStrictEqual(outcome, { _tag: "Seeded", mode: "simulation", settings: SEEDED_SETTINGS, users: 6 });
      assert.deepStrictEqual(yield* counts, {
        changes: SEEDED_SETTINGS + 6,
        // Two per change, and the bootstrap's `BundleVersionPublished` (story 48).
        events: 2 * (SEEDED_SETTINGS + 6) + 1,
        users: 6,
        memoryVersions: 1,
        bundleVersions: 1,
        priceLists: 1,
      });
    }),
  );

  real("REQ-126: every change is applied by bootstrap, with its Proposed and Applied events on day 0", () =>
    Effect.gen(function* () {
      const db = yield* Db;
      const rows = yield* db
        .select()
        .from(operatorChanges)
        .orderBy(asc(operatorChanges.proposedAt), asc(operatorChanges.id));
      for (const row of rows) {
        assert.strictEqual(row.proposer, "bootstrap");
        assert.strictEqual(row.why, "bootstrap");
        assert.isNotNull(row.appliedAt);
        assert.strictEqual(row.workingDay, 0);
        const types = yield* db
          .select({ type: events.type, workingDay: events.workingDay, who: sql<string>`${events.payload}->>'who'` })
          .from(events)
          .where(sql`${events.payload}->>'changeId' = ${row.id}`)
          .orderBy(asc(events.position));
        assert.deepStrictEqual(types, [
          { type: "OperatorChangeProposed", workingDay: 0, who: "bootstrap" },
          { type: "OperatorChangeApplied", workingDay: 0, who: null },
        ]);
      }
      const names = rows.map((row) => row.setting);
      for (const name of [
        "mode",
        "anchorDate",
        ...Object.keys(SettingValues.fields),
        "teacherModel",
        "scoringModel",
        "analystModel",
        "policy",
        "priceList",
        "bundle",
      ]) {
        assert.strictEqual(names.filter((n) => n === name).length, 1, name);
      }
      const userValues = rows.filter((row) => row.setting === "user").map((row) => row.value);
      assert.deepStrictEqual(userValues, [...users]);
      // No password in any change or event.
      const [leak] = yield* db
        .select({ n: count() })
        .from(events)
        .where(sql`${events.payload}::text ilike '%password%'`);
      assert.strictEqual(leak?.n, 0);
    }),
  );

  real("REQ-269, REQ-270, REQ-268, REQ-484: values, policy, bundle and memory, and the Calendar's reader", () =>
    Effect.gen(function* () {
      const settings = yield* Settings;
      assert.deepStrictEqual(yield* settings.values, defaultSettingValues);
      // REQ-490: the per-image estimate is seeded like every value, and a lower one loosens the budget check.
      assert.strictEqual((yield* settings.values).imageEstimateTokens, 3_300);
      const imageEstimate = declarationOf("imageEstimateTokens");
      if (imageEstimate === undefined) return assert.fail("imageEstimateTokens declares no direction");
      assert.isTrue(loosens(imageEstimate, 3_300, 3_299));
      assert.isFalse(loosens(imageEstimate, 3_300, 3_301));
      assert.deepStrictEqual((yield* settings.policy).policy, stubPack.defaults.policy);

      const live = yield* settings.liveBundle;
      assert.deepStrictEqual(live.bundle.model, sim.student);
      assert.deepStrictEqual(live.bundle.instructions, stubPack.defaults.instructions);
      // Story 69: version 1 carries instructions for every identity the kernel runs on it: the pack's two and the
      // analyst. The distiller's text is story 59's.
      for (const identity of [stubPack.schemas.extraction.name, stubPack.schemas.decision.name, "analyst"]) {
        assert.isAbove(live.bundle.instructions[identity]?.length ?? 0, 0, identity);
      }
      assert.deepStrictEqual(live.bundle.values, stubPack.defaults.bundleValues);
      assert.deepStrictEqual(live.bundle.examples, []);
      const db = yield* Db;
      const [bundleRow] = yield* db.select().from(bundleVersions);
      assert.strictEqual(bundleRow?.number, 1);
      const [memoryRow] = yield* db.select().from(memoryVersions);
      assert.strictEqual(memoryRow?.id, live.bundle.memoryVersionId);
      assert.strictEqual(memoryRow?.number, 1);
      assert.strictEqual(memoryRow?.workingDay, 0);
      const [precedents] = yield* db
        .select({ n: count() })
        .from(memoryPrecedents)
        .where(eq(memoryPrecedents.versionId, live.bundle.memoryVersionId));
      assert.strictEqual(precedents?.n, 0);

      const calendar = yield* Calendar;
      assert.deepStrictEqual(yield* calendar.databaseMode, { mode: "simulation", anchorDate: "2026-11-26" });
      assert.strictEqual(yield* calendar.workingDay, 0);
      assert.strictEqual(dateOfWorkingDay((yield* calendar.databaseMode).anchorDate, 6), "2026-12-03");
    }).pipe(Effect.provide(liveServices)),
  );

  real("REQ-303: the analyst starts on the teacher's model and keeps it when the teacher changes", () =>
    Effect.gen(function* () {
      const settings = yield* Settings;
      const before = yield* settings.models;
      assert.deepStrictEqual(before, { teacher: sim.teacher, scoring: sim.scoring, analyst: sim.teacher });
      const store = yield* OperatorChanges;
      const operator = UserId.make(Bun.randomUUIDv7());
      const next = ref("next-teacher");
      const { changeId } = yield* store.propose({ setting: "teacherModel", value: next, who: operator, why: "move" });
      yield* store.apply(changeId);
      const after = yield* settings.models;
      assert.deepStrictEqual(after.teacher, next);
      assert.deepStrictEqual(after.analyst, sim.teacher);
    }).pipe(Effect.provide(Layer.mergeAll(liveServices, liveStore()))),
  );

  real("REQ-474: version one after the bootstrap, a different version two after an operator change", () =>
    Effect.gen(function* () {
      const prices = yield* PriceLists;
      const first = yield* prices.current;
      assert.deepStrictEqual(first.prices, sim.prices);
      const [student, teacher, scoring] = sim.prices;
      const store = yield* OperatorChanges;
      const operator = UserId.make(Bun.randomUUIDv7());
      const replaced = [{ ...student, inputMicroUsdPerMillion: 500_000 }, teacher, scoring];
      const { changeId } = yield* store.propose({ setting: "priceList", value: replaced, who: operator, why: "price" });
      yield* store.apply(changeId);
      const second = yield* prices.current;
      assert.notStrictEqual(second.priceListVersionId, first.priceListVersionId);
      assert.deepStrictEqual(second.prices, replaced);
      const money = convert(sim.student, 1_000_000, 0, second);
      assert.deepStrictEqual(money, {
        microUsd: 500_000,
        label: "converted",
        priceListVersionId: second.priceListVersionId,
      });
      // A second price for one reference is refused.
      const dup = yield* Effect.flip(
        store.propose({ setting: "priceList", value: [student, student], who: operator, why: "dup" }),
      );
      assert.strictEqual(dup._tag, "ValueRefused");
    }).pipe(Effect.provide(Layer.mergeAll(liveServices, liveStore()))),
  );

  real("the bootstrap-only names cannot be proposed", () =>
    Effect.gen(function* () {
      const store = yield* OperatorChanges;
      const operator = UserId.make(Bun.randomUUIDv7());
      for (const setting of ["bundle", "user"]) {
        const error = yield* Effect.flip(store.propose({ setting, value: {}, who: operator, why: "no" }));
        assert.instanceOf(error, UnknownSetting);
      }
    }).pipe(Effect.provide(liveStore())),
  );

  real("REQ-435: a second run in the same mode, with other references, changes nothing", () =>
    Effect.gen(function* () {
      const before = yield* counts;
      const models = yield* Settings.use((s) => s.models).pipe(Effect.provide(liveServices));
      const outcome = yield* bootstrap(inputOf("simulation", "2026-12-01", "other"));
      assert.deepStrictEqual(outcome, { _tag: "Unchanged", mode: "simulation" });
      assert.deepStrictEqual(yield* counts, before);
      assert.deepStrictEqual(yield* Settings.use((s) => s.models).pipe(Effect.provide(liveServices)), models);
    }),
  );

  real("REQ-125: the other mode is refused with a field-free ModeMismatch and writes nothing", () =>
    Effect.gen(function* () {
      const before = yield* counts;
      const error = yield* Effect.flip(bootstrap(inputOf("live", "2026-11-30", "live")));
      assert.instanceOf(error, ModeMismatch);
      assert.deepStrictEqual(Object.keys(error), ["_tag"]);
      assert.deepStrictEqual(yield* counts, before);
    }),
  );
});

layer(freshDatabaseLayer("bootstrap_live"), { timeout: 120_000 })("a live database", (it) => {
  const real = <A, E>(name: string, body: () => Effect.Effect<A, E, DbServices>) =>
    it.effect(name, () => TestClock.withLive(body()));
  const live = inputOf("live", "2026-11-30", "live");

  real("REQ-267, REQ-484: its own student reference in its bundle, stamped on day 1", () =>
    Effect.gen(function* () {
      const outcome = yield* bootstrap(live);
      assert.strictEqual(outcome._tag, "Seeded");
      const settings = yield* Settings;
      const bundle = (yield* settings.liveBundle).bundle;
      assert.deepStrictEqual(bundle.model, live.student);
      assert.deepStrictEqual(bundle.values, stubPack.defaults.bundleValues);
      assert.deepStrictEqual(bundle.instructions, stubPack.defaults.instructions);
      const calendar = yield* Calendar;
      assert.deepStrictEqual(yield* calendar.databaseMode, { mode: "live", anchorDate: "2026-11-30" });
      const db = yield* Db;
      const days = yield* db.selectDistinct({ day: events.workingDay }).from(events);
      assert.deepStrictEqual(days, [{ day: 1 }]);
    }).pipe(Effect.provide(liveServices)),
  );
});

layer(freshDatabaseLayer("bootstrap_lock"), { timeout: 120_000 })("two bootstraps at once", (it) => {
  it.effect("the advisory lock lets one seed; the other sees its mode and is Unchanged", () =>
    TestClock.withLive(
      Effect.gen(function* () {
        const input = inputOf("simulation", "2026-11-26", "lock");
        const outcomes = yield* Effect.all([bootstrap(input), bootstrap(input)], { concurrency: 2 });
        assert.deepStrictEqual(outcomes.map((o) => o._tag).sort(), ["Seeded", "Unchanged"]);
        const c = yield* counts;
        assert.strictEqual(c.changes, SEEDED_SETTINGS + 6);
        assert.strictEqual(c.users, 6);
      }),
    ),
  );
});

class SeedFailed extends Schema.TaggedError<SeedFailed>()("SeedFailed", {}) {}

layer(freshDatabaseLayer("bootstrap_rollback"), { timeout: 120_000 })("a failed user insert", (it) => {
  it.effect("REQ-126: rolls everything back: no change, event, version or user remains", () =>
    TestClock.withLive(
      Effect.gen(function* () {
        const failing = Effect.gen(function* () {
          yield* insertUsers;
          return yield* new SeedFailed();
        });
        const exit = yield* Effect.exit(
          bootstrapDatabase(inputOf("simulation", "2026-11-26", "rollback"), failing).pipe(Effect.provide(pack)),
        );
        assert.isTrue(Exit.isFailure(exit));
        if (Exit.isFailure(exit)) assert.instanceOf(Cause.squash(exit.cause), SeedFailed);
        assert.deepStrictEqual(yield* counts, {
          changes: 0,
          events: 0,
          users: 0,
          memoryVersions: 0,
          bundleVersions: 0,
          priceLists: 0,
        });
      }),
    ),
  );
});
