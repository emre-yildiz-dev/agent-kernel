/**
 * An operator changes a setting by message and reads the change log (story 74, REQ-271, REQ-232, INV-3, INV-13,
 * INV-17, AD-13), against a fresh database bootstrapped with the stub pack and no prices, on the live clock, driven
 * only through `Inbox.accept` and `Outbox.export` over the live Record, Settings and Calendar. The tests run in order
 * on one database.
 *
 * A loosening `Propose` is stored as proposed and never applied, and answered `ConfirmationMissing` (the design notes'
 * conditions): the value is unchanged and the next `Settings.values` read still serves the old one; the export shows
 * the row `proposed` with who and when; a second identical loosening is not applied either; the proposer's own
 * `Confirm` is refused (story 60).
 */
import { assert, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { events } from "@kernel/db/schema/record";
import { operatorChanges } from "@kernel/db/schema/settings";
import { UserId } from "@kernel/domain/ids";
import type { SettingsLogExport } from "@kernel/domain/messages/out/exports/settingsLog";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Gateway } from "@kernel/kernel/gateway/Gateway";
import { PriceLists } from "@kernel/kernel/gateway/priceList";
import { Inbox } from "@kernel/kernel/inbox/Inbox";
import { Reviews } from "@kernel/kernel/memory/Reviews";
import { Outbox } from "@kernel/kernel/outbox/Outbox";
import { packLayer } from "@kernel/kernel/pack";
import { Record } from "@kernel/kernel/record/Record";
import { bootstrapDatabase } from "@kernel/kernel/settings/bootstrap";
import { Settings } from "@kernel/kernel/settings/Settings";
import { defaultSettingValues, SettingValues } from "@kernel/kernel/settings/SettingValues";
import { type DbServices, freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { defaultReaders, RightAnswers, layer as scriptedLayer } from "@kernel/test-utils/scriptedProvider";
import { stubBundleVersion, stubModels, stubPack } from "@kernel/test-utils/stubPack";
import { asc, count, eq, inArray } from "drizzle-orm";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { principalOf, walk } from "../inbox/support.js";
import { engineFor, ladderEarning, memoryHolding, noPrices } from "../workflows/support.js";

const pack = packLayer(stubPack);

/** The kernel's live services over the file's database. */
const kernel = Gateway.layer({ mode: "simulation", scripted: scriptedLayer }).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      Record.layer,
      Settings.layer,
      PriceLists.fixed(noPrices),
      RightAnswers.inMemory([], defaultReaders),
      ladderEarning([]),
      memoryHolding([]),
    ).pipe(Layer.provideMerge(Layer.mergeAll(Calendar.layer, pack))),
  ),
);

/** The Inbox and the Outbox over the live services. */
const env = () =>
  Layer.mergeAll(Inbox.layer(walk.workflow).pipe(Layer.provide(Reviews.layer)), Outbox.layer).pipe(
    Layer.provideMerge(engineFor(walk, kernel)),
  );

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

/** Sends a `Propose` through the Inbox; a `who` in the payload is dropped (INV-17). */
const propose = (setting: string, value: unknown, why: string, principal = operator) =>
  Effect.gen(function* () {
    const inbox = yield* Inbox;
    const forged = UserId.make(Bun.randomUUIDv7());
    return yield* inbox.accept({ _tag: "Propose", setting, value, why, who: forged, proposer: forged }, principal);
  });

const refusalOf = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) => error._tag);

/** The operator's rows of one setting, oldest first. */
const rowsOf = (setting: string) =>
  Effect.gen(function* () {
    const db = yield* Db;
    return yield* db
      .select()
      .from(operatorChanges)
      .where(eq(operatorChanges.setting, setting))
      .orderBy(asc(operatorChanges.proposedAt), asc(operatorChanges.id));
  });

/** The operator-change events of one change, in append order. */
const changeEvents = (changeId: string) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const rows = yield* db
      .select({ type: events.type, payload: events.payload })
      .from(events)
      .where(inArray(events.type, ["OperatorChangeProposed", "OperatorChangeApplied"]))
      .orderBy(asc(events.position));
    return rows.filter((row) => (row.payload as { readonly changeId?: string }).changeId === changeId);
  });

/** How many events and operator changes the database holds. */
const counts = Effect.gen(function* () {
  const db = yield* Db;
  const [stored] = yield* db.select({ n: count() }).from(events);
  const [changes] = yield* db.select({ n: count() }).from(operatorChanges);
  return { events: stored?.n ?? -1, changes: changes?.n ?? -1 };
});

const settingsLog = (principal = operator) =>
  Effect.gen(function* () {
    const outbox = yield* Outbox;
    return (yield* outbox.export("settingsLog", principal)) as SettingsLogExport;
  });

const valuesNow = Effect.gen(function* () {
  const settings = yield* Settings;
  return yield* settings.values;
});

layer(freshDatabaseLayer("operator_change_story74"), { timeout: 120_000 })(
  "An operator changes a setting by message (story 74)",
  (it) => {
    const real = <A, E>(name: string, body: () => Effect.Effect<A, E, DbServices>) =>
      it.effect(name, () => TestClock.withLive(body()));

    real("the database is bootstrapped", () =>
      Effect.gen(function* () {
        assert.strictEqual((yield* bootstrap)._tag, "Seeded");
      }),
    );

    real("REQ-271: a tightening Propose is applied, with the operator as who, and the fold serves it", () =>
      Effect.gen(function* () {
        assert.strictEqual((yield* valuesNow).intakeThreshold, 0.8);
        assert.deepStrictEqual(yield* propose("intakeThreshold", 0.9, "fewer unreadable receipts pass"), {});
        assert.strictEqual((yield* valuesNow).intakeThreshold, 0.9);

        const rows = (yield* rowsOf("intakeThreshold")).filter((row) => row.proposer !== "bootstrap");
        assert.strictEqual(rows.length, 1);
        const [row] = rows;
        if (row === undefined) return assert.fail("no row");
        assert.strictEqual(row.proposer, `user:${operator.userId}`);
        assert.strictEqual(row.why, "fewer unreadable receipts pass");
        assert.isFalse(row.loosens);
        assert.isNotNull(row.appliedAt);
        assert.deepStrictEqual(row.value, 0.9);

        const appended = yield* changeEvents(row.id);
        assert.deepStrictEqual(
          appended.map((e) => e.type),
          ["OperatorChangeProposed", "OperatorChangeApplied"],
        );
        const proposedEvent = appended[0]?.payload as { readonly who?: string } | undefined;
        assert.strictEqual(proposedEvent?.who, operator.userId);
      }).pipe(Effect.provide(env())),
    );

    real("REQ-271: a loosening Propose is stored as proposed, never applied, and refused as ConfirmationMissing", () =>
      Effect.gen(function* () {
        const before = (yield* rowsOf("intakeThreshold")).length;
        assert.strictEqual(
          yield* refusalOf(propose("intakeThreshold", 0.5, "let more through")),
          "ConfirmationMissing",
        );

        // (a) The value is unchanged, and the next read of `Settings.values` (what the walk reads) serves the old one.
        assert.strictEqual((yield* valuesNow).intakeThreshold, 0.9);

        const rows = yield* rowsOf("intakeThreshold");
        assert.strictEqual(rows.length, before + 1);
        const loosening = rows.at(-1);
        if (loosening === undefined) return assert.fail("no row");
        assert.isTrue(loosening.loosens);
        assert.isNull(loosening.appliedAt);
        assert.strictEqual(loosening.proposer, `user:${operator.userId}`);
        assert.deepStrictEqual(
          (yield* changeEvents(loosening.id)).map((e) => e.type),
          ["OperatorChangeProposed"],
        );

        // (b) The export shows the row proposed, not applied, with who and when.
        const log = yield* settingsLog();
        const listed = log.changes.find((change) => change.changeId === loosening.id);
        if (listed === undefined) return assert.fail("the loosening is not in the change log");
        assert.strictEqual(listed.state, "proposed");
        assert.strictEqual(listed.who, operator.userId);
        assert.strictEqual(listed.why, "let more through");
        assert.strictEqual(listed.at.epochMilliseconds, loosening.proposedAt.getTime());
        assert.isUndefined(listed.confirmer);
        assert.deepStrictEqual(
          log.current.find((c) => c.setting === "intakeThreshold"),
          { setting: "intakeThreshold", value: 0.9 },
        );

        // (c) A second identical loosening is not applied either.
        assert.strictEqual(
          yield* refusalOf(propose("intakeThreshold", 0.5, "let more through")),
          "ConfirmationMissing",
        );
        const again = yield* rowsOf("intakeThreshold");
        assert.strictEqual(again.length, before + 2);
        for (const row of again.slice(before)) assert.isNull(row.appliedAt);
        assert.strictEqual((yield* valuesNow).intakeThreshold, 0.9);

        // (d) The proposer cannot confirm their own change (story 60): PostgreSQL refuses it.
        const inbox = yield* Inbox;
        assert.strictEqual(
          yield* refusalOf(inbox.accept({ _tag: "Confirm", changeId: loosening.id, why: "second person" }, operator)),
          "ConfirmerIsProposer",
        );
        assert.strictEqual((yield* valuesNow).intakeThreshold, 0.9);
      }).pipe(Effect.provide(env())),
    );

    real("REQ-271: workingDay, policy, mode after bootstrap and a bad value are refused, and store nothing", () =>
      Effect.gen(function* () {
        const before = yield* counts;
        assert.strictEqual(yield* refusalOf(propose("workingDay", 4, "skip ahead")), "UnknownSetting");
        assert.strictEqual(yield* refusalOf(propose("policy", stubPack.defaults.policy, "a policy")), "UnknownSetting");
        assert.strictEqual(yield* refusalOf(propose("noSuchSetting", 1, "nothing")), "UnknownSetting");
        assert.strictEqual(yield* refusalOf(propose("mode", "live", "go live")), "SettingIsFixed");
        assert.strictEqual(yield* refusalOf(propose("intakeThreshold", 2, "out of range")), "ValueRefused");
        assert.strictEqual(yield* refusalOf(propose("queueCapacity", "many", "not a number")), "ValueRefused");
        assert.deepStrictEqual(yield* counts, before);
      }).pipe(Effect.provide(env())),
    );

    real("REQ-232: the export after two more applied changes, with the teacher's maximum output once priced", () =>
      Effect.gen(function* () {
        const unpriced = yield* settingsLog();
        // No price list prices a reference yet: no maximum output is listed.
        assert.deepStrictEqual(unpriced.models, {
          teacher: { ...stubModels.teacher },
          scoring: { ...stubModels.scoring },
          analyst: { ...stubModels.teacher },
        });

        assert.deepStrictEqual(yield* propose("queueCapacity", 120, "more judging"), {});
        const price = {
          provider: stubModels.teacher.provider,
          modelId: stubModels.teacher.modelId,
          inputMicroUsdPerMillion: 3_000_000,
          outputMicroUsdPerMillion: 15_000_000,
          maxOutputTokens: 8_192,
        };
        assert.deepStrictEqual(yield* propose("priceList", [price], "the teacher's published prices"), {});

        const log = yield* settingsLog();

        // Current: every setting value, folded.
        const expected = { ...defaultSettingValues, intakeThreshold: 0.9, queueCapacity: 120 };
        assert.deepStrictEqual(log.current.map((c) => c.setting).sort(), Object.keys(SettingValues.fields).sort());
        for (const { setting, value } of log.current) {
          assert.deepStrictEqual(value, expected[setting as keyof typeof expected], setting);
        }

        // Changes: every row, oldest first, the operator's three applied ones with who and why.
        const db = yield* Db;
        const [all] = yield* db.select({ n: count() }).from(operatorChanges);
        assert.strictEqual(log.changes.length, all?.n);
        const mine = log.changes.filter((change) => change.who === operator.userId && change.state === "applied");
        assert.deepStrictEqual(
          mine.map((change) => [change.setting, change.why]),
          [
            ["intakeThreshold", "fewer unreadable receipts pass"],
            ["queueCapacity", "more judging"],
            ["priceList", "the teacher's published prices"],
          ],
        );
        const queue = mine[1];
        const [queueRow] = (yield* rowsOf("queueCapacity")).filter((row) => row.proposer !== "bootstrap");
        assert.strictEqual(queue?.at.epochMilliseconds, queueRow?.appliedAt?.getTime());
        assert.deepStrictEqual(queue?.value, 120);
        assert.isTrue(log.changes.some((change) => change.who === "bootstrap" && change.setting === "mode"));

        // Bundles: the bootstrap's version 1, with its model.
        assert.strictEqual(log.bundles.length, 1);
        assert.deepStrictEqual(log.bundles[0]?.model, stubBundleVersion.bundle.model);

        // Models: typed, the teacher's (and the analyst's, the same reference) with its maximum output.
        const reported = { value: 8_192, label: "reported" as const };
        assert.deepStrictEqual(log.models, {
          teacher: { ...stubModels.teacher, maxOutputTokens: reported },
          scoring: { ...stubModels.scoring },
          analyst: { ...stubModels.teacher, maxOutputTokens: reported },
        });
      }).pipe(Effect.provide(env())),
    );

    real("REQ-232: the settings export is the operator's alone", () =>
      Effect.gen(function* () {
        for (const role of ["employee", "finance"] as const) {
          assert.strictEqual(yield* refusalOf(settingsLog(principalOf(role))), "RoleRefused");
        }
      }).pipe(Effect.provide(env())),
    );
  },
);
